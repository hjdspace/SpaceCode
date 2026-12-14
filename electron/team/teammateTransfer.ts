/**
 * 队友导出 / 导入 / 模板分享（#172）——主进程服务。
 *
 * 职责（对齐 OpenBot instance-transfer-service / agent-template-service，
 * 按 SpaceCode 单机形态收敛）：
 *  - **导出**：从团队库读队友/频道/分组，读 MCP 定义文件（值剥离），读全局
 *    技能正文（技能名 → SKILL.md 内联），组装 manifest 后写 `*.json.part`
 *    再 rename（原子替换，不留半截文件）。绝不写 secret。
 *  - **导入**：decodeTransferManifest / decodeAgentTemplate 严格校验后逐个
 *    agent 应用；单个 agent 失败只回滚它自己（归档式清理 + 记忆回滚），
 *    其余继续。权限钳制：bypassPermissions → default 并逐条 warning；
 *    automationEnabled 一律强制 false 并逐条 warning。
 *  - **模板**：导出单人快照（指令 + 技能正文 + 头像 + 推荐起手）；导入得到
 *    全新队友：无记忆、无目录、无 MCP、权限钳制同迁移。
 *
 * 不引入多设备 / 远端服务器基础设施（issue 实施纪律 1）。
 */
import { randomUUID } from 'crypto'
import { readFileSync, renameSync, writeFileSync } from 'fs'
import type { Database as DatabaseType } from 'better-sqlite3'
import type { TeamDatabase } from './database'
import { teamError } from './errors'
import {
  createAgentMemory,
  listAgentMemories,
  setAgentMemoryInclusion,
} from './agentMemories'
import { listTeammateRows } from './teammates'
import {
  createChannelRow,
  addChannelMemberRow,
  listChannelRows,
  listChannelMembersRow,
} from './channels'
import {
  readTeamSidebarLayout,
  writeTeamSidebarLayout,
} from './layout'
import type { TeammateSummary } from '@/shared/channels/team'
import { readAutomationAgentStates } from '../automation/store'
import {
  AgentTemplateFile,
  TRANSFER_FORMAT,
  TRANSFER_VERSION,
  TEMPLATE_FORMAT,
  TEMPLATE_VERSION,
  TransferAgentEntry,
  TransferChannelEntry,
  TransferFormatError,
  TransferGroupEntry,
  TransferManifestFile,
  TransferMcpEntry,
  TransferSkillEntry,
  containsTransferSecret,
  decodeAgentTemplate,
  decodeTransferManifest,
  type DecodedTransfer,
} from '@/shared/teammateTransfer'
import type { McpServerWithSecrets, SkillContentSource } from './transferSources'

// ── 公共类型 ──────────────────────────────────────────────────────────

/** 导出选项：整队迁移按队友 id 集合选择；模板只挑一个。 */
export interface ExportTransferOptions {
  teammateIds: string[]
}

/** 导出结果：文件路径 + 逐条 warning（如某技能正文不可读）。 */
export interface TransferFileResult {
  path: string
  warnings: Array<{ key: string; params: Record<string, string | number> }>
}

/** 预览：导入前让用户看到文件里有什么（agent 列表 + 频道 + 清单式警告）。 */
export interface TransferPreview {
  appVersion: string
  exportedAt: string | null
  agents: Array<{
    key: string
    name: string
    title: string
    skillCount: number
    memoryCount: number
    directoryCount: number
    permissionClamped: boolean
    automationDisabled: boolean
    nameExists: boolean
  }>
  channels: Array<{ key: string; name: string; members: string[] }>
  hasSettings: boolean
  warnings: Array<{ key: string; params: Record<string, string | number> }>
}

export interface TemplatePreview {
  appVersion: string
  exportedAt: string | null
  name: string
  title: string
  skillCount: number
}

/** 导入结果：成功的队友 + 逐项失败原因 + 清单式警告。 */
export interface TransferApplyResult {
  imported: TeammateSummary[]
  skipped: Array<{ key: string; name: string; reasonKey: string; params: Record<string, string | number> }>
  warnings: Array<{ key: string; params: Record<string, string | number> }>
}

export interface TemplateApplyResult {
  teammate: TeammateSummary
  warnings: Array<{ key: string; params: Record<string, string | number> }>
}

export interface CreateTeammateTransferServiceOptions {
  db: TeamDatabase
  /** 读 MCP 服务器定义（含 env/header 值）；导出侧做值剥离。 */
  loadMcpServers: () => McpServerWithSecrets[]
  /** 写入一条 MCP 服务器定义（导入侧；mcp-servers.json 的写路径）。 */
  saveMcpServer: (server: McpServerWithSecrets & { enabled: boolean }) => void
  /** 按技能名读全局技能正文；读不到返回 null（导出 warning，模板拒绝）。 */
  readSkillContent: (name: string) => string | null
  /** 写入内联技能正文到全局技能目录（导入侧）；本机已有同名技能返回 false 不覆盖。 */
  writeSkillContent: (name: string, markdown: string) => boolean
  /** app 版本号，写进 manifest source。 */
  appVersion: string
  /** 测试注入稳定 id；缺省随机 UUID。 */
  newTeammateId?: () => string
  newChannelId?: () => string
  now?: () => Date
}

type Warning = { key: string; params: Record<string, string | number> }

// ── 服务 ──────────────────────────────────────────────────────────────

export function createTeammateTransferService(
  options: CreateTeammateTransferServiceOptions,
): TeammateTransferService {
  const { db } = options
  const now = options.now ?? (() => new Date())
  const newTeammateId = options.newTeammateId ?? (() => randomUUID())
  const newChannelId = options.newChannelId ?? (() => randomUUID())

  function toTeamError(err: TransferFormatError): never {
    if (err.code === 'transferNewerVersion') {
      throw teamError('transferNewerVersion', err.params)
    }
    if (err.code === 'transferEmpty') throw teamError('invalidTransferFile')
    if (err.code === 'invalidTemplateFile') throw teamError('invalidTemplateFile')
    throw teamError('invalidTransferFile')
  }

  // ── 迁移导出 ──────────────────────────────────────────────────────

  function exportTransfer(
    input: ExportTransferOptions & { targetPath: string },
  ): TransferFileResult {
    if (!Array.isArray(input.teammateIds) || input.teammateIds.length === 0) {
      throw teamError('invalidTransferInput')
    }
    const all = listTeammateRows(db.connection)
    const selected = input.teammateIds
      .map((id) => all.find((teammate) => teammate.id === id))
      .filter((teammate): teammate is TeammateSummary => teammate !== undefined)
    if (selected.length !== input.teammateIds.length) {
      throw teamError('teammateNotFound')
    }

    const warnings: Warning[] = []
    const byKey = new Map<string, string>()
    const agents: TransferAgentEntry[] = selected.map((teammate, index) => {
      const key = `agent-${index + 1}`
      byKey.set(teammate.id, key)
      return { ...exportAgent(teammate, warnings), key }
    })

    const channels = exportChannels(byKey)
    const settings = exportSettings(byKey, warnings)
    const manifest: TransferManifestFile = {
      format: TRANSFER_FORMAT,
      version: TRANSFER_VERSION,
      source: { appVersion: options.appVersion, exportedAt: now().toISOString() },
      agents,
      channels,
      settings,
    }
    writeJsonAtomic(input.targetPath, JSON.stringify(manifest, null, 2))
    return { path: input.targetPath, warnings }
  }

  function exportAgent(teammate: TeammateSummary, warnings: Warning[]): TransferAgentEntry {
    // 验收硬约束：指令 / 记忆 / 技能正文里出现真实密钥形态时拒绝导出，
    // 提示用户先清理（对齐 OpenBot assertNoSecrets 的拒绝语义）。
    // 主进程不持有界面文案；错误只带队友名，渲染层用 i18n 键本地化。
    if (
      containsTransferSecret(teammate.instructions)
      || memoriesOf(teammate.id).essential.concat(memoriesOf(teammate.id).searchable)
        .some((memory) => containsTransferSecret(memory.text))
    ) {
      throw teamError('transferContainsSecret', { name: teammate.name })
    }
    const skills: TransferSkillEntry[] = []
    for (const name of teammate.skills) {
      const markdown = options.readSkillContent(name)
      if (markdown === null) {
        warnings.push({ key: 'team.transfer.warnings.skillMissing', params: { name } })
        skills.push({ name })
      } else {
        if (containsTransferSecret(markdown)) {
          throw teamError('transferContainsSecret', { name: teammate.name })
        }
        skills.push({ name, markdown })
      }
    }
    const memories = memoriesOf(teammate.id)
    const automation = readAutomationAgentStates(db.connection)[teammate.id]
    return {
      key: '',
      name: teammate.name,
      title: teammate.title,
      instructions: teammate.instructions,
      provider: teammate.provider,
      model: teammate.model,
      reasoningEffort: teammate.reasoningEffort,
      backupModels: teammate.backupModels ?? [],
      avatarSeed: teammate.avatarSeed,
      avatarHue: teammate.avatarHue,
      avatarColor: teammate.avatarColor,
      avatarUrl: teammate.avatarUrl,
      avatarShape: teammate.avatarShape,
      avatarFace: teammate.avatarFace,
      directoryCount: teammate.directoryBindings.length,
      skills,
      mcpServers: teammate.mcpServers,
      permissionProfile: teammate.permissionProfile,
      automationEnabled: automation?.enabled === true,
      memories: memories.essential
        .concat(memories.searchable)
        .map((memory) => ({ text: memory.text, inclusion: memory.inclusion })),
    }
  }

  function memoriesOf(teammateId: string): ReturnType<typeof listAgentMemories> {
    return listAgentMemories(db.connection, teammateId)
  }

  function exportChannels(byKey: Map<string, string>): TransferChannelEntry[] {
    const out: TransferChannelEntry[] = []
    for (const channel of listChannelRows(db.connection, defaultTeamId(), false)) {
      const members = listChannelMembersRow(db.connection, channel.id)
        .map((member) => byKey.get(member.memberId))
        .filter((key): key is string => key !== undefined)
      if (members.length === 0) continue
      if (containsTransferSecret(channel.purpose) || containsTransferSecret(channel.instructions ?? '')) {
        throw teamError('transferContainsSecret', { name: channel.name })
      }
      const coordinator = channel.coordinatorId ? (byKey.get(channel.coordinatorId) ?? null) : null
      out.push({
        key: `channel-${out.length + 1}`,
        name: channel.name,
        purpose: channel.purpose,
        instructions: channel.instructions ?? '',
        members,
        coordinator: coordinator && members.includes(coordinator) ? coordinator : null,
      })
    }
    return out
  }

  function exportSettings(byKey: Map<string, string>, warnings: Warning[]): TransferManifestFile['settings'] {
    const existing = new Set<string>()
    const mcpServers: TransferMcpEntry[] = []
    for (const server of options.loadMcpServers()) {
      if (existing.has(server.name)) continue
      existing.add(server.name)
      mcpServers.push(stripMcpValues(server, warnings))
    }
    const layout = readTeamSidebarLayout(db.connection, defaultTeamId())
    const groups: TransferGroupEntry[] = []
    for (const group of layout.groups) {
      const agentKeys = layout.memberOrder.flatMap((id) => {
        const key = byKey.get(id)
        return key && layout.memberAssignments[id] === group.id ? [key] : []
      })
      if (agentKeys.length === 0) continue
      groups.push({ name: group.name, agentKeys })
    }
    if (mcpServers.length === 0 && groups.length === 0) return null
    return { mcpServers, groups }
  }

  function stripMcpValues(server: McpServerWithSecrets, warnings: Warning[]): TransferMcpEntry {
    const envNames = Object.keys(server.env ?? {})
    const headerNames = Object.keys(server.headers ?? {})
    if (envNames.length + headerNames.length > 0) {
      warnings.push({
        key: 'team.transfer.warnings.mcpValuesCleared',
        params: { name: server.name },
      })
    }
    const url = server.url ? stripUrlCredentials(server.url) : undefined
    return {
      name: server.name,
      ...(server.type ? { type: server.type } : {}),
      ...(server.command ? { command: server.command } : {}),
      ...(server.args && server.args.length > 0
        ? { args: server.args.map((arg) => redactSecretArg(arg)) }
        : {}),
      ...(url ? { url } : {}),
      envNames,
      headerNames,
    }
  }

  // ── 迁移预览 / 导入 ────────────────────────────────────────────────

  function previewTransfer(path: string): TransferPreview {
    const decoded = decodeOrThrow(path)
    const existingNames = new Set(
      listTeammateRows(db.connection).map((teammate) => teammate.name.toLowerCase()),
    )
    return {
      appVersion: decoded.manifest.source.appVersion,
      exportedAt: decoded.manifest.source.exportedAt,
      agents: decoded.manifest.agents.map((agent) => ({
        key: agent.key,
        name: agent.name,
        title: agent.title,
        skillCount: agent.skills.length,
        memoryCount: agent.memories.length,
        directoryCount: agent.directoryCount,
        permissionClamped: agent.permissionProfile === 'bypassPermissions',
        automationDisabled: agent.automationEnabled,
        nameExists: existingNames.has(agent.name.toLowerCase()),
      })),
      channels: decoded.manifest.channels.map((channel) => ({
        key: channel.key,
        name: channel.name,
        members: channel.members,
      })),
      hasSettings: decoded.manifest.settings !== null,
      warnings: decoded.warnings,
    }
  }

  function applyTransfer(
    path: string,
    input: { keys: string[]; includeSettings: boolean },
  ): TransferApplyResult {
    const decoded = decodeOrThrow(path)
    const selected = decoded.manifest.agents.filter((agent) => input.keys.includes(agent.key))
    if (selected.length !== input.keys.length) throw teamError('invalidTransferInput')

    const warnings: Warning[] = [...decoded.warnings]
    const imported: TeammateSummary[] = []
    const skipped: TransferApplyResult['skipped'] = []
    const agentIds = new Map<string, string>()

    for (const agent of selected) {
      const result = importAgent(agent, warnings)
      if ('error' in result) {
        skipped.push({ key: agent.key, name: agent.name, reasonKey: result.error, params: {} })
      } else {
        imported.push(result.teammate)
        agentIds.set(agent.key, result.teammate.id)
      }
    }

    for (const channel of decoded.manifest.channels) {
      const members = channel.members.flatMap((key) => {
        const id = agentIds.get(key)
        return id ? [id] : []
      })
      if (members.length === 0) continue
      importChannel(channel, members, warnings)
    }

    if (input.includeSettings && decoded.manifest.settings) {
      importGroups(decoded.manifest.settings.groups, agentIds, warnings)
      warnings.push(...importMcpServers(decoded.manifest.settings.mcpServers))
    }

    return { imported, skipped, warnings }
  }

  function importAgent(
    agent: TransferAgentEntry,
    warnings: Warning[],
  ): { teammate: TeammateSummary } | { error: string } {
    const id = newTeammateId()
    const at = now().toISOString()
    // 权限钳制：Full access（bypassPermissions）→ default；其余低档保持。
    let permissionProfile = agent.permissionProfile
    if (permissionProfile === 'bypassPermissions') {
      permissionProfile = 'default'
      warnings.push({ key: 'team.transfer.warnings.permissionClamped', params: { name: agent.name } })
    }
    // 自动化开关一律关闭（导入的是新队友，不该继承原机器的脚本授权）。
    if (agent.automationEnabled) {
      warnings.push({ key: 'team.transfer.warnings.automationOff', params: { name: agent.name } })
    }
    const missingSkills = agent.skills.filter((entry) => entry.markdown === undefined)
    if (missingSkills.length > 0) {
      warnings.push({
        key: 'team.transfer.warnings.skillByRefOnly',
        params: { name: agent.name, count: missingSkills.length },
      })
    }
    if (agent.directoryCount > 0) {
      warnings.push({
        key: 'team.transfer.warnings.directoriesNotMigrated',
        params: { name: agent.name, count: agent.directoryCount },
      })
    }
    // 内联技能正文落盘：本机已有同名技能保持原样（不覆盖用户自己的版本）。
    for (const skill of agent.skills) {
      if (skill.markdown === undefined) continue
      try {
        if (options.writeSkillContent(skill.name, skill.markdown)) {
          warnings.push({
            key: 'team.transfer.warnings.skillRestored',
            params: { name: skill.name },
          })
        }
      } catch {
        warnings.push({
          key: 'team.transfer.warnings.skillWriteFailed',
          params: { name: skill.name },
        })
      }
    }

    try {
      insertTeammateFromTransfer(db.connection, {
        id,
        teamId: defaultTeamId(),
        agent,
        permissionProfile,
        at,
      })
      for (const memory of agent.memories) {
        const created = createAgentMemory(db.connection, {
          teamId: defaultTeamId(),
          teammateId: id,
          text: memory.text,
          origin: 'manual',
          inclusion: memory.inclusion,
          at,
          newId: () => randomUUID(),
        })
        if (created.inclusion !== memory.inclusion) {
          setAgentMemoryInclusion(db.connection, {
            teammateId: id,
            memoryId: created.id,
            inclusion: memory.inclusion,
            at,
            actor: 'user',
          })
        }
      }
      const teammate = listTeammateRows(db.connection).find((row) => row.id === id)
      if (!teammate) throw new Error('teammate vanished after insert')
      return { teammate }
    } catch {
      rollbackTeammate(id)
      return { error: 'team.transfer.warnings.agentFailed' }
    }
  }

  function rollbackTeammate(teammateId: string): void {
    try {
      db.connection
        .prepare('DELETE FROM agent_memory_selection WHERE memory_id IN (SELECT id FROM agent_memories WHERE teammate_id = ?)')
        .run(teammateId)
      db.connection.prepare('DELETE FROM agent_memories WHERE teammate_id = ?').run(teammateId)
      db.connection.prepare('DELETE FROM teammates WHERE id = ?').run(teammateId)
    } catch {
      // 回滚尽力而为：单个 agent 失败不阻断其余导入（OpenBot 同款策略）
    }
  }

  function importChannel(
    channel: TransferChannelEntry,
    members: string[],
    warnings: Warning[],
  ): void {
    const at = now().toISOString()
    try {
      const created = createChannelRow(db.connection, {
        id: newChannelId(),
        teamId: defaultTeamId(),
        name: channel.name,
        purpose: channel.purpose,
        instructions: channel.instructions,
        directories: [],
        coordinatorId: null,
        at,
      })
      for (const memberId of members) {
        addChannelMemberRow(db.connection, { channelId: created.id, memberId, role: 'agent', at })
      }
    } catch {
      warnings.push({
        key: 'team.transfer.warnings.channelFailed',
        params: { name: channel.name },
      })
    }
  }

  function importGroups(
    groups: TransferGroupEntry[],
    agentIds: Map<string, string>,
    warnings: Warning[],
  ): void {
    if (groups.length === 0) return
    const layout = readTeamSidebarLayout(db.connection, defaultTeamId())
    let next = layout
    for (const group of groups) {
      const members = group.agentKeys.flatMap((key) => {
        const id = agentIds.get(key)
        return id ? [id] : []
      })
      if (members.length === 0) continue
      const existing = next.groups.find(
        (candidate) => candidate.name.toLowerCase() === group.name.toLowerCase(),
      )
      const groupId = existing?.id ?? randomUUID()
      next = {
        ...next,
        revision: next.revision + 1,
        groups: existing
          ? next.groups
          : [...next.groups, { id: groupId, name: group.name, parentId: null }],
        memberAssignments: {
          ...next.memberAssignments,
          ...Object.fromEntries(members.map((id) => [id, groupId])),
        },
        memberOrder: [...next.memberOrder, ...members.filter((id) => !next.memberOrder.includes(id))],
      }
    }
    if (next !== layout) {
      try {
        writeTeamSidebarLayout(db.connection, defaultTeamId(), next, now().toISOString())
      } catch {
        warnings.push({ key: 'team.transfer.warnings.groupsFailed', params: {} })
      }
    }
  }

  /**
   * MCP 服务器导入（#172）：同名跳过（不覆盖本机已有定义），新条目按
   * saveMcpServer 注入。**导入的条目一律 disabled**（OpenBot 同款策略：
   * 文件可以指定任意 command，导入后由用户检查再启用）。env/header 的值
   * 不在文件里 —— 只恢复键名并逐条提醒重填。
   */
  function importMcpServers(servers: TransferMcpEntry[]): Warning[] {
    const warnings: Warning[] = []
    const existing = new Map(options.loadMcpServers().map((server) => [server.name, server]))
    for (const server of servers) {
      if (existing.has(server.name)) continue
      try {
        options.saveMcpServer({
          name: server.name,
          ...(server.type ? { type: server.type } : {}),
          ...(server.command ? { command: server.command } : {}),
          ...(server.args && server.args.length > 0 ? { args: server.args } : {}),
          ...(server.url ? { url: server.url } : {}),
          ...(server.envNames.length > 0
            ? { env: Object.fromEntries(server.envNames.map((name) => [name, ''])) }
            : {}),
          ...(server.headerNames.length > 0
            ? { headers: Object.fromEntries(server.headerNames.map((name) => [name, ''])) }
            : {}),
          enabled: false,
        })
        warnings.push({
          key: 'team.transfer.warnings.mcpImportedDisabled',
          params: { name: server.name },
        })
      } catch {
        warnings.push({
          key: 'team.transfer.warnings.mcpImportFailed',
          params: { name: server.name },
        })
      }
    }
    return warnings
  }

  // ── 模板导出 / 导入 ────────────────────────────────────────────────

  function exportTemplate(teammateId: string, targetPath: string): TransferFileResult {
    const teammate = listTeammateRows(db.connection).find((row) => row.id === teammateId)
    if (!teammate) throw teamError('teammateNotFound', { teammateId })
    // 模板是要公开分享的文件：指令里出现密钥形态直接拒绝（OpenBot 同款）。
    if (containsTransferSecret(teammate.instructions)) {
      throw teamError('transferContainsSecret', { name: teammate.name })
    }

    const warnings: Warning[] = []
    const skills: TransferSkillEntry[] = []
    for (const name of teammate.skills) {
      const markdown = options.readSkillContent(name)
      if (markdown === null) {
        // 与迁移导出同口径：正文缺失也保留名称引用 + warning，不静默丢技能
        warnings.push({ key: 'team.transfer.warnings.skillMissing', params: { name } })
        skills.push({ name })
      } else {
        if (containsTransferSecret(markdown)) {
          throw teamError('transferContainsSecret', { name: teammate.name })
        }
        skills.push({ name, markdown })
      }
    }
    const template: AgentTemplateFile = {
      format: TEMPLATE_FORMAT,
      version: TEMPLATE_VERSION,
      source: { appVersion: options.appVersion, exportedAt: now().toISOString() },
      name: teammate.name,
      title: teammate.title,
      instructions: teammate.instructions,
      provider: teammate.provider,
      model: teammate.model,
      reasoningEffort: teammate.reasoningEffort,
      avatarSeed: teammate.avatarSeed,
      avatarHue: teammate.avatarHue,
      avatarColor: teammate.avatarColor,
      avatarUrl: teammate.avatarUrl,
      avatarShape: teammate.avatarShape,
      avatarFace: teammate.avatarFace,
      skills,
      openers: [],
    }
    writeJsonAtomic(targetPath, JSON.stringify(template, null, 2))
    return { path: targetPath, warnings }
  }

  function previewTemplate(path: string): TemplatePreview {
    const template = readTemplate(path)
    return {
      appVersion: template.source.appVersion,
      exportedAt: template.source.exportedAt,
      name: template.name,
      title: template.title,
      skillCount: template.skills.length,
    }
  }

  function applyTemplate(path: string): TemplateApplyResult {
    const template = readTemplate(path)
    const warnings: Warning[] = []
    const id = newTeammateId()
    // 模板导入永远从 default 权限起（issue：新队友按「新建」钳制）。
    const draft: TransferAgentEntry = {
      ...templateToAgent(template),
      key: `template-${id}`,
    }
    const result = importAgent(draft, warnings)
    if ('error' in result) throw teamError('templateApplyFailed')
    return { teammate: result.teammate, warnings }
  }

  function templateToAgent(template: AgentTemplateFile): Omit<TransferAgentEntry, 'key'> {
    return {
      name: template.name,
      title: template.title,
      instructions: template.instructions,
      provider: template.provider,
      model: template.model,
      reasoningEffort: template.reasoningEffort,
      backupModels: [],
      avatarSeed: template.avatarSeed,
      avatarHue: template.avatarHue,
      avatarColor: template.avatarColor,
      avatarUrl: template.avatarUrl,
      avatarShape: template.avatarShape,
      avatarFace: template.avatarFace,
      directoryCount: 0,
      skills: template.skills,
      mcpServers: [],
      permissionProfile: 'default',
      automationEnabled: false,
      memories: [],
    }
  }

  // ── 辅助 ──────────────────────────────────────────────────────────

  function decodeOrThrow(path: string): DecodedTransfer {
    let raw: string
    try {
      raw = readFileSync(path, 'utf-8')
    } catch {
      throw teamError('invalidTransferFile')
    }
    try {
      return decodeTransferManifest(raw)
    } catch (err) {
      if (err instanceof TransferFormatError) toTeamError(err)
      throw err
    }
  }

  function readTemplate(path: string): AgentTemplateFile {
    let raw: string
    try {
      raw = readFileSync(path, 'utf-8')
    } catch {
      throw teamError('invalidTemplateFile')
    }
    try {
      return decodeAgentTemplate(raw)
    } catch (err) {
      if (err instanceof TransferFormatError) toTeamError(err)
      throw err
    }
  }

  function defaultTeamId(): string {
    return 'team-default'
  }

  return {
    exportTransfer,
    previewTransfer,
    applyTransfer,
    exportTemplate,
    previewTemplate,
    applyTemplate,
  }
}

export interface TeammateTransferService {
  exportTransfer(input: ExportTransferOptions & { targetPath: string }): TransferFileResult
  previewTransfer(path: string): TransferPreview
  applyTransfer(
    path: string,
    input: { keys: string[]; includeSettings: boolean },
  ): TransferApplyResult
  exportTemplate(teammateId: string, targetPath: string): TransferFileResult
  previewTemplate(path: string): TemplatePreview
  applyTemplate(path: string): TemplateApplyResult
}

// ── 纯函数（导出测试共用） ────────────────────────────────────────────

/** URL 去掉 user/password/query/hash（有的服务把 key 放 path，query 一律剥）。 */
export function stripUrlCredentials(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) return url
  parsed.username = ''
  parsed.password = ''
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString()
}

const SECRET_ARG_NAME = /token|secret|password|passwd|api[-_]?key|apikey|auth|credential|private[-_]?key|access[-_]?key/iu

/** `name=value` 或 `--flag value` 形态里名字像 secret 的，值清空。 */
export function redactSecretArg(arg: string): string {
  const separator = /[=:]/u.exec(arg)
  if (separator && separator.index > 0 && SECRET_ARG_NAME.test(arg.slice(0, separator.index))) {
    return arg.slice(0, separator.index + 1)
  }
  const equals = arg.indexOf('=')
  if (equals > 0) return `${arg.slice(0, equals + 1)}${stripUrlCredentials(arg.slice(equals + 1))}`
  return stripUrlCredentials(arg)
}

/** `*.json.part` → rename 原子写：中途崩溃不留半截目标文件。 */
export function writeJsonAtomic(path: string, content: string): void {
  const part = `${path}.part`
  writeFileSync(part, content, 'utf-8')
  renameSync(part, path)
}

/** 导入侧：把 manifest agent 写进 teammates 表（复用 normalize 的严格校验）。 */
export function insertTeammateFromTransfer(
  db: DatabaseType,
  input: {
    id: string
    teamId: string
    agent: TransferAgentEntry
    permissionProfile: TransferAgentEntry['permissionProfile']
    at: string
  },
): void {
  const { id, teamId, agent, permissionProfile, at } = input
  db.prepare(
    `INSERT INTO teammates(
       id, team_id, name, title, instructions, provider, model, reasoning_effort,
       backup_models_json,
       avatar_seed, avatar_hue, avatar_color, avatar_url, avatar_shape, avatar_face,
       directory_bindings_json, skills_json, mcp_servers_json,
       permission_profile, status, archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, 'idle', NULL, ?, ?)`,
  ).run(
    id,
    teamId,
    agent.name,
    agent.title,
    agent.instructions,
    agent.provider,
    agent.model,
    agent.reasoningEffort,
    JSON.stringify(agent.backupModels),
    agent.avatarSeed,
    agent.avatarHue,
    agent.avatarColor,
    agent.avatarUrl,
    agent.avatarShape,
    agent.avatarFace,
    JSON.stringify(agent.skills.map((skill) => skill.name)),
    JSON.stringify(agent.mcpServers),
    permissionProfile,
    at,
    at,
  )
}

/** 类型再导出（electron 侧引用）。 */
export type { SkillContentSource, McpServerWithSecrets }
