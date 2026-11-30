/**
 * Skill Manager V2 — Core Service
 *
 * bootstrap(): Ensure directories + DB exist, seed built-in agents.
 * getOverview(): Return SkillManagerOverview DTO.
 * refresh(): Full scan of center library + known agent directories.
 *
 * Reference: AgentBro `src-tauri/src/skills/v2/service.rs`
 */

import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { Db, SCHEMA_VERSION } from '../db'
import { defaultCenterPath, defaultSqlitePath, hashDir, hashDirContents, isIgnoredEntry, isSkillDir, nowIso, readFrontmatter, buildFileTree, removePath, discoverAgentSkillPaths, expandTilde, inferSkillId, inspectPath, isSymlink, normalizePathKey, pathExists, sanitizeBasename } from '../fsutil'
import { readMcpServers, readPlugins } from '../agentConfigReaders'
import type { AgentRow, AgentDetailRow, SkillRow, TargetBadgeRow, PackRow, UnmanagedRow, IssueRow, SkillDetailRow, SourceRow, TargetRow, ClaimRow } from '../rows'
import { scanCenterLibrary } from '../scanner'
import { SkillInstaller } from '../skillInstaller'
import { BUNDLED_SKILLS, bundledSourceUri, readBundledSeedState, writeBundledSeedState, BundledSeedState } from '../bundledSkills'
import { classifyTarget } from '@/lib/targetClassifier'
import { agentSkillDirs, getBuiltInAgent, getBuiltInAgents, inheritsSharedAgentsSkills, pluginCachePathForAgent, readOnlyAgentSkillDirs, sharedSkillsDir } from '../agentRegistry'
import { detectAgentVersion } from '../agentVersions'
import { DiagnosisEngine } from '../diagnosis'
import { exportSnapshot, SkillManagerSnapshot } from '../snapshot'
import type { AgentSummary, SkillManagerOverview, SkillManagerSettings, SkillPackSummary, SkillPackDetail, SkillSummary, DiagnosisIssue, UnmanagedItemDto, SkillManagerMetrics, SkillDetail, SkillSource, SkillTarget, SkillTargetClaim, DeleteCenterSkillPreview, AddCenterSkillInput, AddCenterSkillCandidate, AddCenterSkillPreview, AddCenterSkillDecision, AddCenterSkillResult, SourceType, InstallMode, DistributionPreview, DistributionResult, AdoptOption, AdoptPreview, AdoptBatchItem, AdoptBatchResult, AgentInventoryScanResult, UpsertPackInput, RemovePackFromAgentPreview, RemovePackFromAgentResult, DeletePackPreview, CopySyncPreview, CopySyncResult, CopySyncAction, CopyTargetDiffPreview, AgentDetail, AgentSkillInventoryAgent, AgentSkillInventoryItem } from '@/types/skillManagerV2'
import { distributionMethods } from './distribution'

// ── Default settings ───────────────────────────────────────────────

const DEFAULT_SETTINGS: SkillManagerSettings = {
  centerLibraryPath: '',
  defaultInstallMode: 'link',
  linkFailPolicy: 'copy',
  startupScan: true,
  showUnmanaged: true,
}

// ── Service class ──────────────────────────────────────────────────

export class SkillManagerService {
  private db: Db
  private centerPath: string
  private installer: SkillInstaller

  private constructor(dbPath?: string, centerPath?: string) {
    const resolvedCenterPath = centerPath ?? defaultCenterPath()
    this.centerPath = resolvedCenterPath
    this.db = Db.open(dbPath ?? defaultSqlitePath())
    this.installer = new SkillInstaller(() => this.getSettings().linkFailPolicy)
  }

  /**
   * Bootstrap: ensure directories exist, open DB, seed built-in agents and bundled skills.
   *
   * `bundledRoot` 是内置技能的资源根（`bundledSkillsRoot()` 的解析结果）；不传就没有可读的资源，
   * 于是跳过 seed —— 测试传自己的 db/center 时不会再三把仓库里那份技能塞进临时中心库。
   * Returns the service instance.
   */
  static bootstrap(dbPath?: string, centerPath?: string, bundledRoot?: string): SkillManagerService {
    const resolvedCenterPath = centerPath ?? defaultCenterPath()

    // Ensure center library directory exists
    fs.mkdirSync(resolvedCenterPath, { recursive: true })

    // Ensure skill-manager directory exists
    const skillMgrDir = path.dirname(dbPath ?? defaultSqlitePath())
    fs.mkdirSync(skillMgrDir, { recursive: true })

    const service = new SkillManagerService(dbPath, resolvedCenterPath)

    // Seed built-in agents into DB
    service.seedBuiltInAgents()

    // Save default settings if not present
    service.ensureDefaultSettings()

    // 内置技能：正文随构建生成、随应用发布，装到 Agent 的动作在这里完成（票 07）
    if (bundledRoot) service.seedBundledSkills(bundledRoot)

    return service
  }

  /** Close the database connection. */
  close(): void {
    this.db.close()
  }

  // ── Settings ────────────────────────────────────────────────────

  getSettings(): SkillManagerSettings {
    const raw = this.db.loadSettingsJson()
    const settings: SkillManagerSettings = { ...DEFAULT_SETTINGS }
    if (raw['centerLibraryPath']) {
      settings.centerLibraryPath = raw['centerLibraryPath'] as string
    } else {
      settings.centerLibraryPath = this.centerPath
    }
    if (raw['defaultInstallMode']) {
      settings.defaultInstallMode = raw['defaultInstallMode'] as 'link' | 'copy'
    }
    if (raw['linkFailPolicy']) {
      settings.linkFailPolicy = raw['linkFailPolicy'] as 'ask' | 'copy'
    }
    if (typeof raw['startupScan'] === 'boolean') {
      settings.startupScan = raw['startupScan'] as boolean
    }
    if (typeof raw['showUnmanaged'] === 'boolean') {
      settings.showUnmanaged = raw['showUnmanaged'] as boolean
    }
    return settings
  }

  updateSettings(patch: Partial<SkillManagerSettings>): SkillManagerSettings {
    const current = this.getSettings()
    const updated = { ...current, ...patch }
    const json: Record<string, unknown> = {
      centerLibraryPath: updated.centerLibraryPath,
      defaultInstallMode: updated.defaultInstallMode,
      linkFailPolicy: updated.linkFailPolicy,
      startupScan: updated.startupScan,
      showUnmanaged: updated.showUnmanaged,
    }
    this.db.saveSettingsJson(json)
    return updated
  }

  private ensureDefaultSettings(): void {
    const raw = this.db.loadSettingsJson()
    if (Object.keys(raw).length === 0) {
      this.db.saveSettingsJson({
        centerLibraryPath: this.centerPath,
        defaultInstallMode: 'link',
        linkFailPolicy: 'copy',
        startupScan: true,
        showUnmanaged: true,
      })
    }
  }

  // ── Agent registry ──────────────────────────────────────────────

  /**
   * 注册表是 Agent 路径的唯一来源，所以内置条目的路径每次启动都刷新：
   * `CLAUDE_CONFIG_DIR` 这类环境变量改了以后，分发与 seed 才不会再写回旧目录。
   * 只动路径列，版本与扫描时间是别的写入方的事。
   */
  private seedBuiltInAgents(): void {
    const now = nowIso()
    const agents = getBuiltInAgents()
    const stmt = this.db.conn.prepare(`
      INSERT INTO agents (id, display_name, skills_dir, config_path, mcp_config_path, enabled, last_scanned_at)
      VALUES (?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        skills_dir = excluded.skills_dir,
        config_path = excluded.config_path,
        mcp_config_path = excluded.mcp_config_path
    `)
    for (const agent of agents) {
      stmt.run(agent.id, agent.displayName, agent.skillsDir, agent.configPath, agent.mcpConfigPath, now)
    }
  }

  // ── Bundled skills (票 07) ───────────────────────────────────────

  /**
   * Seed 内置技能：正文由构建生成并随应用发布，中心库里它是普通技能，装到 Agent 走同一条
   * 分发链路。四条语义各有归属（口径见 ADR 0016）：
   * - 从未 seed 过且中心库没有同名技能 → 写中心库；
   * - 内置版本变化 → 重写中心库（技能正文与渲染端版本同批升级）；
   * - 用户删掉 → 保持删除，直到下次版本变化才重新出现；
   * - Target 只铺一次 → 用户从 Agent 卸载后，下次启动不再自动铺回去。
   */
  private seedBundledSkills(bundledRoot: string): void {
    const state: BundledSeedState = readBundledSeedState(this.db)

    for (const spec of BUNDLED_SKILLS) {
      const sourceDir = path.join(bundledRoot, spec.skillId)
      // 资源缺失（打包异常，或开发期没跑生成脚本）：不该拖住启动
      if (!isSkillDir(sourceDir)) continue

      const seeded = state[spec.skillId]
      const version = hashDirContents(sourceDir)
      const inCenter = this.hasCenterSkill(spec.skillId)
      const record: BundledSeedState[string] = seeded ?? { version: '', targets: [] }

      // 中心库里那份不是我们 seed 的（用户自己导入的同名技能）：不覆盖，也不替它铺 Target
      if (inCenter && !seeded) continue
      // 用户删掉了 seed 过的那份而内置版本没变：保持删除，等下次升级再回来
      if (!inCenter && seeded && seeded.version === version) continue

      if (!seeded || seeded.version !== version) {
        if (!this.writeBundledSkill(spec.skillId, sourceDir, version)) continue
        record.version = version
        state[spec.skillId] = record
      }
      // 中心库那份是重新出现的：Agent 侧的安装也算没铺过，重铺一次
      if (!inCenter) record.targets = []

      for (const agentId of spec.targetAgentIds) {
        // 之后用户改了 CLAUDE_CONFIG_DIR，已登记的目标路径不在这里迁移 —— 移动旧安装属于
        // 分发/诊断的职责，不该由启动 seed 顺手做。
        if (record.targets.includes(agentId)) continue
        if (this.placeBundledTarget(spec.skillId, agentId)) record.targets.push(agentId)
      }
    }

    writeBundledSeedState(this.db, state)
  }

  private hasCenterSkill(skillId: string): boolean {
    return Boolean(
      this.db.conn.prepare('SELECT 1 FROM skills WHERE id = ?').get(skillId)
    )
  }

  /** 把内置资源拷进中心库并登记 `bundled` 来源；失败只跳过这份技能。 */
  private writeBundledSkill(skillId: string, sourceDir: string, version: string): boolean {
    const dest = path.join(this.centerPath, skillId)
    try {
      // 中心库自己持有一份副本：应用资源目录是只读的，链接过去会让升级变成断链
      const result = this.installer.install(sourceDir, dest, 'copy')
      if (result.error) throw new Error(result.error)
      this.recordSourceAfterWrite(skillId, dest, sourceDir, {
        sourcePath: sourceDir,
        sourceType: 'bundled',
        sourceUri: bundledSourceUri(skillId),
        sourceRef: version,
      })
      return true
    } catch (e) {
      console.warn(`[SkillManager] bundled skill seed failed: ${skillId}: ${(e as Error).message}`)
      return false
    }
  }

  /**
   * 按默认安装模式把内置技能铺到某个 Agent（link 失败按 linkFailPolicy 退 copy）。
   * 返回 false 表示这次没铺成 —— 不记进 seed 状态，下次启动还有机会（例如用户先接管了）。
   */
  private placeBundledTarget(skillId: string, agentId: string): boolean {
    const agentRow = this.db.conn.prepare('SELECT skills_dir FROM agents WHERE id = ?').get(agentId) as
      | { skills_dir: string | null }
      | undefined
    const skillRow = this.db.conn.prepare('SELECT center_path, current_hash FROM skills WHERE id = ?').get(skillId) as
      | { center_path: string; current_hash: string }
      | undefined
    if (!agentRow?.skills_dir || !skillRow) return false

    const existing = this.db.conn.prepare(
      'SELECT id FROM skill_targets WHERE skill_id = ? AND agent_id = ?'
    ).get(skillId, agentId)
    if (existing) return true

    const targetPath = path.join(agentRow.skills_dir, skillId)
    // 断链是本模块自己删中心库技能留下的，可以覆盖；真实存在的未管理技能不动它。
    const kind = inspectPath(targetPath).kind
    if (kind !== 'missing' && kind !== 'broken_symlink') return false

    const mode = this.getSettings().defaultInstallMode
    const result = this.installer.installToTarget(skillRow.center_path, targetPath, mode)
    if (result.error) {
      console.warn(`[SkillManager] bundled target failed: ${skillId} → ${agentId}: ${result.error}`)
      return false
    }

    this.writeTargetAndClaim(skillId, agentId, targetPath, mode, result.actualMode, skillRow.current_hash)
    return true
  }

  listAgents(): AgentSummary[] {
    const rows = this.db.conn.prepare(`
      SELECT a.id, a.display_name, a.skills_dir, a.config_path, a.mcp_config_path, a.plugin_dir,
             a.version, a.latest_version, a.enabled, a.last_scanned_at,
             (SELECT COUNT(*) FROM skill_targets t WHERE t.agent_id = a.id) AS managed_count,
             (SELECT COUNT(*) FROM unmanaged_items u WHERE u.agent_id = a.id) AS unmanaged_count
      FROM agents a
      ORDER BY a.display_name
    `).all() as AgentRow[]

    return rows.map((r) => {
      const installed = this.isAgentInstalled(r)
      return {
        id: r.id,
        displayName: r.display_name,
        skillsDir: r.skills_dir,
        configPath: r.config_path,
        mcpConfigPath: r.mcp_config_path,
        pluginDir: r.plugin_dir,
        version: r.version,
        latestVersion: r.latest_version,
        enabled: r.enabled === 1,
        installed,
        lastScannedAt: r.last_scanned_at,
        managedSkillCount: r.managed_count,
        unmanagedCount: r.unmanaged_count,
      }
    })
  }

  private isAgentInstalled(row: AgentRow): boolean {
    const candidates = [
      row.skills_dir,
      row.config_path,
      row.mcp_config_path,
      pluginCachePathForAgent(row.id),
    ].filter((value): value is string => Boolean(value))
    return candidates.some((candidate) => pathExists(candidate))
      || row.managed_count > 0
      || row.unmanaged_count > 0
  }

  /**
   * Detect and persist CLI versions for all installed agents (parallel, best-effort).
   * Reference: AgentBro `programs.rs` `build_agent_list`.
   */
  async refreshAgentVersions(): Promise<void> {
    const installed = this.listAgents().filter((a) => a.installed && a.id !== 'agents')
    const entries = await Promise.all(
      installed.map(async (agent): Promise<[string, string | null]> => [
        agent.id,
        await detectAgentVersion(agent.id),
      ])
    )
    for (const [id, version] of entries) {
      if (version) this.setAgentVersion(id, version)
    }
  }

  /** Persist a detected CLI version for an agent. */
  private setAgentVersion(agentId: string, version: string): void {
    this.db.conn.prepare('UPDATE agents SET version = ? WHERE id = ?').run(version, agentId)
  }

  // ── Skills ──────────────────────────────────────────────────────

  listCenterSkills(): SkillSummary[] {
    const rows = this.db.conn.prepare(`
      SELECT s.id, s.name, s.description, s.skill_type, s.center_path, s.current_hash,
             s.created_at, s.updated_at,
             (SELECT ss.source_type FROM skill_sources ss WHERE ss.skill_id = s.id) AS source_type
      FROM skills s
      ORDER BY s.name
    `).all() as SkillRow[]

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      skillType: r.skill_type,
      centerPath: r.center_path,
      currentHash: r.current_hash,
      status: 'ok' as const,
      sourceType: (r.source_type ?? null) as SkillSummary['sourceType'],
      agentBadges: this.getAgentBadges(r.id),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  private getAgentBadges(skillId: string): SkillSummary['agentBadges'] {
    const rows = this.db.conn.prepare(`
      SELECT t.agent_id, t.actual_mode, t.status, a.display_name
      FROM skill_targets t
      JOIN agents a ON a.id = t.agent_id
      WHERE t.skill_id = ?
    `).all(skillId) as TargetBadgeRow[]

    return rows.map((r) => ({
      agentId: r.agent_id,
      agentName: r.display_name,
      mode: r.actual_mode as 'link' | 'copy',
      status: r.status as SkillSummary['agentBadges'][0]['status'],
    }))
  }

  // ── Packs ───────────────────────────────────────────────────────

  listPacks(): SkillPackSummary[] {
    const rows = this.db.conn.prepare(`
      SELECT p.id, p.name, p.description, p.tags_json, p.created_at, p.updated_at,
             (SELECT COUNT(*) FROM skill_pack_members m WHERE m.pack_id = p.id) AS member_count,
             (SELECT COUNT(DISTINCT tc.pack_id) FROM skill_target_claims tc WHERE tc.pack_id = p.id) AS applied_agent_count
      FROM skill_packs p
      ORDER BY p.name
    `).all() as PackRow[]

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      tags: JSON.parse(r.tags_json) as string[],
      memberCount: r.member_count,
      appliedAgentCount: r.applied_agent_count,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  // ── Unmanaged ───────────────────────────────────────────────────

  listUnmanaged(): UnmanagedItemDto[] {
    const rows = this.db.conn.prepare(`
      SELECT id, item_type, agent_id, path, inferred_skill_id, hash, reason, first_seen_at, last_seen_at
      FROM unmanaged_items
      ORDER BY last_seen_at DESC
    `).all() as UnmanagedRow[]

    return rows.map((r) => ({
      id: r.id,
      itemType: r.item_type as UnmanagedItemDto['itemType'],
      agentId: r.agent_id,
      path: r.path,
      inferredSkillId: r.inferred_skill_id,
      hash: r.hash,
      reason: r.reason,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
    }))
  }

  // ── Diagnosis issues ────────────────────────────────────────────

  listDiagnosisIssues(): DiagnosisIssue[] {
    const rows = this.db.conn.prepare(`
      SELECT id, issue_type, severity, entity_type, entity_id, title, detail, fix_kind, payload_json, created_at, resolved_at
      FROM diagnosis_issues
      WHERE resolved_at IS NULL
      ORDER BY
        CASE severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
        created_at DESC
    `).all() as IssueRow[]

    return rows.map((r) => ({
      id: r.id,
      issueType: r.issue_type,
      severity: r.severity as DiagnosisIssue['severity'],
      entityType: r.entity_type as DiagnosisIssue['entityType'],
      entityId: r.entity_id,
      title: r.title,
      detail: r.detail,
      fixKind: r.fix_kind as DiagnosisIssue['fixKind'],
      payloadJson: r.payload_json,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at,
    }))
  }

  // ── Overview ────────────────────────────────────────────────────

  getOverview(): SkillManagerOverview {
    const skills = this.listCenterSkills()
    const agents = this.listAgents()
    const packs = this.listPacks()
    const issues = this.listDiagnosisIssues()
    const unmanaged = this.listUnmanaged()

    const agentTargetCount = this.db.conn
      .prepare('SELECT COUNT(*) AS c FROM skill_targets')
      .get() as { c: number }

    const metrics: SkillManagerMetrics = {
      centerSkillCount: skills.length,
      agentTargetCount: agentTargetCount.c,
      unmanagedCount: unmanaged.length,
      diagnosisIssueCount: issues.length,
    }

    return {
      metrics,
      settings: this.getSettings(),
      skills,
      agents,
      packs,
      issues,
      unmanaged,
    }
  }

  // ── Refresh ─────────────────────────────────────────────────────

  /**
   * Full scan: scan center library directory for skills, update DB,
   * then re-scan every agent directory so unmanaged rows stay fresh.
   * Reference: AgentBro `service.rs` `refresh()` = scan_center_into_db + scan_all_agents_into_db.
   */
  refresh(): SkillManagerOverview {
    this.scanCenterLibraryInternal()
    this.scanAllAgentsIntoDb()
    return this.getOverview()
  }

  /**
   * Startup scan: center library only (fast). The full agent scan is heavier
   * (hashes every discovered skill dir) and runs in the background after init,
   * mirroring AgentBro's `startupScan` behavior.
   */
  initScan(): SkillManagerOverview {
    this.scanCenterLibraryInternal()
    return this.getOverview()
  }

  /**
   * Re-scan every registered agent's skill directories into the DB.
   * Each agent scan wipes and rewrites its unmanaged rows.
   */
  private scanAllAgentsIntoDb(): void {
    const rows = this.db.conn
      .prepare('SELECT id FROM agents ORDER BY id')
      .all() as Array<{ id: string }>
    for (const row of rows) {
      this.scanAgentInventory(row.id)
    }
  }

  /**
   * Scan the center library directory for skill subdirectories.
   * Add new skills to DB, update existing ones.
   * Delegates to scanner.ts.
   */
  private scanCenterLibraryInternal(): void {
    scanCenterLibrary(this.db, this.centerPath)
  }

  // ── Database info ───────────────────────────────────────────────

  getDbPath(): string {
    return this.db.conn.name
  }

  getCenterPath(): string {
    return this.centerPath
  }

  getSchemaVersion(): number {
    return SCHEMA_VERSION
  }

  getTableNames(): string[] {
    return this.db.listTables()
  }

  /** Get the underlying Db instance (for tests). */
  getDb(): Db {
    return this.db
  }

  // ── Skill Detail (Slice 2) ─────────────────────────────────────

  /**
   * Get full detail for a single skill: frontmatter, source, targets, claims, file tree.
   * Returns null if the skill id is not found in the DB.
   */
  getSkillDetail(skillId: string): SkillDetail | null {
    const row = this.db.conn.prepare(`
      SELECT id, name, description, skill_type, center_path, current_hash,
             frontmatter_json, created_at, updated_at, last_scanned_at
      FROM skills WHERE id = ?
    `).get(skillId) as SkillDetailRow | undefined

    if (!row) return null

    const source = this.getSkillSource(skillId)
    const targets = this.getSkillTargets(skillId)
    const claims = this.getSkillTargetClaims(skillId)
    const files = buildFileTree(row.center_path, 3)

    return {
      id: row.id,
      name: row.name,
      description: row.description,
      skillType: row.skill_type,
      centerPath: row.center_path,
      currentHash: row.current_hash,
      frontmatterJson: row.frontmatter_json,
      source,
      targets,
      claims,
      files,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastScannedAt: row.last_scanned_at,
    }
  }

  private getSkillSource(skillId: string): SkillSource | null {
    const row = this.db.conn.prepare(`
      SELECT skill_id, source_type, source_uri, source_ref, imported_from_agent,
             imported_from_path, installed_via, created_at, updated_at
      FROM skill_sources WHERE skill_id = ?
    `).get(skillId) as SourceRow | undefined

    if (!row) return null

    return {
      skillId: row.skill_id,
      sourceType: row.source_type as SkillSource['sourceType'],
      sourceUri: row.source_uri,
      sourceRef: row.source_ref,
      importedFromAgent: row.imported_from_agent,
      importedFromPath: row.imported_from_path,
      installedVia: row.installed_via,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private getSkillTargets(skillId: string): SkillTarget[] {
    const rows = this.db.conn.prepare(`
      SELECT id, skill_id, agent_id, target_path, install_mode, actual_mode,
             source_hash, current_hash, status, created_at, updated_at
      FROM skill_targets WHERE skill_id = ?
      ORDER BY created_at
    `).all(skillId) as TargetRow[]

    return rows.map((r) => ({
      id: r.id,
      skillId: r.skill_id,
      agentId: r.agent_id,
      targetPath: r.target_path,
      installMode: r.install_mode as SkillTarget['installMode'],
      actualMode: r.actual_mode as SkillTarget['actualMode'],
      sourceHash: r.source_hash,
      currentHash: r.current_hash,
      status: r.status as SkillTarget['status'],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  private getSkillTargetClaims(skillId: string): SkillTargetClaim[] {
    const rows = this.db.conn.prepare(`
      SELECT c.id, c.target_id, c.claim_type, c.pack_id, c.created_at
      FROM skill_target_claims c
      JOIN skill_targets t ON t.id = c.target_id
      WHERE t.skill_id = ?
      ORDER BY c.created_at
    `).all(skillId) as ClaimRow[]

    return rows.map((r) => ({
      id: r.id,
      targetId: r.target_id,
      claimType: r.claim_type as SkillTargetClaim['claimType'],
      packId: r.pack_id,
      createdAt: r.created_at,
    }))
  }

  // ── Delete Center Skill (Slice 2) ──────────────────────────────

  /**
   * Preview deleting a center library skill.
   * Returns the skill info and any affected agent targets.
   * Returns null if the skill id is not found.
   */
  previewDeleteCenterSkill(skillId: string): DeleteCenterSkillPreview | null {
    const row = this.db.conn.prepare(`
      SELECT id, name FROM skills WHERE id = ?
    `).get(skillId) as { id: string; name: string } | undefined

    if (!row) return null

    const affectedTargets = this.getSkillTargets(skillId)

    return {
      skillId: row.id,
      skillName: row.name,
      affectedTargets,
    }
  }

  /**
   * Execute deletion of a center library skill.
   * Removes: DB record (skills, skill_sources, skill_targets, skill_target_claims via cascade),
   *          filesystem directory, and every managed agent install (Revoke — see ADR 0016).
   * Throws if the skill id is not found.
   */
  executeDeleteCenterSkill(skillId: string): void {
    const row = this.db.conn.prepare(`
      SELECT id, center_path FROM skills WHERE id = ?
    `).get(skillId) as { id: string; center_path: string } | undefined

    if (!row) {
      throw new Error(`Skill not found: ${skillId}`)
    }

    // 撤销要先读：删 skills 行会级联掉 target 行，路径就没了
    const targetPaths = this.getSkillTargets(skillId).map((t) => t.targetPath)

    // Delete from DB (cascade will handle skill_sources, skill_targets, skill_target_claims)
    this.db.conn.prepare('DELETE FROM skills WHERE id = ?').run(skillId)

    // Delete the directory from filesystem
    removePath(row.center_path)
    // Agent 侧的安装跟着中心库一起走：留下副本等于留下一个未管理的同名技能，
    // 既读不到中心库的更新，也会挡住后续的重新分发。
    for (const targetPath of targetPaths) {
      removePath(targetPath)
    }
  }

  // ── Add Center Skill (Slice 3) ──────────────────────────────────

  /**
   * Preview adding an external skill to the center library.
   * Validates the source, computes hashes, and detects conflicts.
   *
   * Reference: AgentBro `service.rs` `preview_add_center_skill()`
   */
  previewAddCenterSkill(input: AddCenterSkillInput): AddCenterSkillPreview {
    const expandedSrc = expandTilde(input.sourcePath)

    if (!pathExists(expandedSrc)) {
      throw new Error(`Source path does not exist: ${expandedSrc}`)
    }

    if (!fs.statSync(expandedSrc).isDirectory()) {
      throw new Error(`Source path is not a directory: ${expandedSrc}`)
    }

    // Determine skill directories to process
    const dirs = this.resolveSkillDirs(expandedSrc, input.multi ?? false)

    if (dirs.length === 0) {
      throw new Error(
        'No valid skill directories found (each must contain SKILL.md)'
      )
    }

    const candidates: AddCenterSkillCandidate[] = []
    const blockers: AddCenterSkillCandidate[] = []
    let unchangedCount = 0

    for (const dir of dirs) {
      const proposed = inferSkillId(dir)
      const fm = readFrontmatter(dir)
      const name = fm.map.get('name') ?? proposed
      const description = fm.map.get('description') ?? ''
      const hash = hashDir(dir)

      // Check if a skill with this ID already exists in DB
      const existing = this.db.conn.prepare(
        'SELECT id, current_hash, center_path FROM skills WHERE id = ?'
      ).get(proposed) as { id: string; current_hash: string; center_path: string } | undefined

      if (!existing) {
        // No conflict → create
        candidates.push({
          skillId: proposed,
          proposedSkillId: proposed,
          name,
          description,
          sourceDir: dir,
          hash,
          action: 'create',
          existingSourceType: null,
          reason: null,
        })
        continue
      }

      // Skill exists — check if same source
      const sourceRow = this.db.conn.prepare(
        'SELECT source_type, source_uri FROM skill_sources WHERE skill_id = ?'
      ).get(proposed) as { source_type: string; source_uri: string | null } | undefined

      const sameSource = this.sourcesMatchForCandidate(input, dir, sourceRow)

      if (sameSource) {
        // Same source → check if content is unchanged
        if (existing.current_hash === hash) {
          unchangedCount++
          continue
        }
        // Content differs → update
        candidates.push({
          skillId: proposed,
          proposedSkillId: proposed,
          name,
          description,
          sourceDir: dir,
          hash,
          action: 'update',
          existingSourceType: (sourceRow?.source_type as SourceType) ?? null,
          reason: null,
        })
      } else {
        // Different source → blocked
        blockers.push({
          skillId: proposed,
          proposedSkillId: proposed,
          name,
          description,
          sourceDir: dir,
          hash,
          action: 'blocked',
          existingSourceType: (sourceRow?.source_type as SourceType) ?? null,
          reason: `A different skill already uses id '${proposed}'. Choose overwrite, rename, or skip.`,
        })
      }
    }

    return {
      candidates,
      blockers,
      unchangedCount,
      centerPath: this.centerPath,
    }
  }

  /**
   * Execute adding an external skill to the center library.
   * Processes decisions for blocked items, copies files, records sources.
   *
   * Reference: AgentBro `service.rs` `execute_add_center_skill()`
   */
  executeAddCenterSkill(
    input: AddCenterSkillInput,
    decisions: AddCenterSkillDecision[]
  ): AddCenterSkillResult {
    const preview = this.previewAddCenterSkill(input)

    fs.mkdirSync(this.centerPath, { recursive: true })

    const created: string[] = []
    const updated: string[] = []
    const skipped: string[] = []

    // Build decision lookup
    const decisionMap = new Map<string, AddCenterSkillDecision>()
    for (const d of decisions) {
      decisionMap.set(d.skillId, d)
    }

    // Process blockers — require explicit decision
    for (const blocker of preview.blockers) {
      const dec = decisionMap.get(blocker.skillId)

      if (!dec) {
        throw new Error(
          `Blocked skill '${blocker.skillId}' requires an explicit decision (overwrite/rename/skip).`
        )
      }

      if (dec.resolution === 'skip') {
        skipped.push(blocker.skillId)
        continue
      }

      if (dec.resolution === 'update') {
        // Overwrite existing
        this.writeSkillToCenter(blocker.skillId, blocker.sourceDir, input)
        updated.push(blocker.skillId)
        continue
      }

      if (dec.resolution === 'create') {
        // Rename
        const newId = dec.proposedSkillId ?? `${blocker.skillId}-import`
        this.writeSkillToCenter(newId, blocker.sourceDir, input)
        created.push(newId)
        continue
      }
    }

    // Process candidates — create/update unless skip
    for (const cand of preview.candidates) {
      const dec = decisionMap.get(cand.skillId)

      if (dec?.resolution === 'skip') {
        skipped.push(cand.skillId)
        continue
      }

      if (cand.action === 'update') {
        this.writeSkillToCenter(cand.skillId, cand.sourceDir, input)
        updated.push(cand.skillId)
        continue
      }

      // Create — allow rename override
      const newId = dec?.proposedSkillId
      if (newId && newId !== cand.skillId) {
        this.writeSkillToCenter(newId, cand.sourceDir, input)
        created.push(newId)
      } else {
        this.writeSkillToCenter(cand.skillId, cand.sourceDir, input)
        created.push(cand.skillId)
      }
    }

    // Auto-scan center library to update DB
    scanCenterLibrary(this.db, this.centerPath)

    return {
      skillIds: created,
      updated,
      skipped,
    }
  }

  // ── Add Center Skill helpers ────────────────────────────────────

  /**
   * Resolve which directories to process from the source path.
   * If multi is true, scan all subdirectories that are valid skill dirs.
   * If the source itself is a skill dir, use it directly.
   * Otherwise, scan subdirectories for skill dirs.
   */
  private resolveSkillDirs(srcPath: string, multi: boolean): string[] {
    if (multi) {
      return this.scanSubDirsForSkills(srcPath)
    }

    if (isSkillDir(srcPath)) {
      return [srcPath]
    }

    // Not a skill dir itself — try scanning subdirectories
    return this.scanSubDirsForSkills(srcPath)
  }

  /** Scan immediate subdirectories for valid skill directories. */
  private scanSubDirsForSkills(parentDir: string): string[] {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(parentDir, { withFileTypes: true })
    } catch {
      return []
    }

    const dirs: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.isSymbolicLink()) continue
      if (isIgnoredEntry(entry.name)) continue
      const subDir = path.join(parentDir, entry.name)
      if (isSkillDir(subDir)) {
        dirs.push(subDir)
      }
    }
    return dirs
  }

  /**
   * Check if the input source matches the existing DB source for a candidate.
   * Same source means same source_type AND (same source_uri OR same hash if no URI).
   */
  private sourcesMatchForCandidate(
    input: AddCenterSkillInput,
    sourceDir: string,
    existing: { source_type: string; source_uri: string | null } | undefined
  ): boolean {
    if (!existing) {
      // No source record — compare by hash
      const sourceHash = hashDir(sourceDir)
      const skillRow = this.db.conn.prepare(
        'SELECT current_hash FROM skills WHERE id = ?'
      ).get(inferSkillId(sourceDir)) as { current_hash: string } | undefined
      return skillRow?.current_hash === sourceHash
    }

    // Same source type?
    if (existing.source_type !== input.sourceType) return false

    // If both have URIs, compare them
    if (existing.source_uri && input.sourceUri) {
      return existing.source_uri === input.sourceUri
    }

    // If neither has URI, compare by hash
    if (!existing.source_uri && !input.sourceUri) {
      const sourceHash = hashDir(sourceDir)
      const skillRow = this.db.conn.prepare(
        'SELECT current_hash FROM skills WHERE id = ?'
      ).get(inferSkillId(sourceDir)) as { current_hash: string } | undefined
      return skillRow?.current_hash === sourceHash
    }

    // One has URI, the other doesn't → different sources
    return false
  }

  /**
   * Write a skill from sourceDir into the center library at centerPath/skillId.
   * Overwrites existing directory if present, then records the source.
   */
  private writeSkillToCenter(
    skillId: string,
    sourceDir: string,
    input: AddCenterSkillInput
  ): void {
    const dest = path.join(this.centerPath, skillId)

    // Remove existing destination if present
    if (pathExists(dest)) {
      removePath(dest)
    }

    const mode: InstallMode = (input.importMode === 'link' && input.sourceType === 'local_folder') ? 'link' : 'copy'
    const installResult = this.installer.install(sourceDir, dest, mode)
    if (installResult.error) throw new Error(installResult.error)

    // Record source in DB
    this.recordSourceAfterWrite(skillId, dest, sourceDir, input)
  }

  /**
   * Record/update the skill and source rows in the DB after writing to disk.
   */
  private recordSourceAfterWrite(
    skillId: string,
    destPath: string,
    sourceDir: string,
    input: AddCenterSkillInput
  ): void {
    const fm = readFrontmatter(destPath)
    const name = fm.map.get('name') ?? skillId
    const description = fm.map.get('description') ?? ''
    const hash = hashDir(destPath)
    const frontmatterJson = JSON.stringify(Object.fromEntries(fm.map))
    const now = nowIso()

    this.db.transaction((tx) => {
      // Upsert skill row
      tx.prepare(`
        INSERT INTO skills (id, name, description, skill_type, center_path, current_hash, frontmatter_json, created_at, updated_at, last_scanned_at)
        VALUES (?, ?, ?, 'skill', ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          current_hash = excluded.current_hash,
          frontmatter_json = excluded.frontmatter_json,
          updated_at = excluded.updated_at,
          last_scanned_at = excluded.last_scanned_at
      `).run(skillId, name, description, destPath, hash, frontmatterJson, now, now, now)

      // Upsert source row
      const sourceUri = input.sourceUri ?? sourceDir
      tx.prepare(`
        INSERT INTO skill_sources (skill_id, source_type, source_uri, source_ref, imported_from_agent, imported_from_path, installed_via, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'spacecode', ?, ?)
        ON CONFLICT(skill_id) DO UPDATE SET
          source_type = excluded.source_type,
          source_uri = excluded.source_uri,
          source_ref = excluded.source_ref,
          imported_from_agent = excluded.imported_from_agent,
          imported_from_path = excluded.imported_from_path,
          updated_at = excluded.updated_at
      `).run(
        skillId,
        input.sourceType,
        sourceUri,
        input.sourceRef ?? null,
        input.importedFromAgent ?? null,
        input.importedFromPath ?? null,
        now,
        now
      )
    })
  }

  // ── Diagnosis (Slice 8) ────────────────────────────────────────

  /**
   * Run a full diagnosis scan: clear old issues, detect new ones, persist to DB.
   * Returns the list of new issues found.
   *
   * Reference: AgentBro `src-tauri/src/skills/v2/diagnosis.rs` `run()`
   */
  runDiagnosis(): DiagnosisIssue[] {
    const engine = new DiagnosisEngine(this.db, this.centerPath)
    return engine.run()
  }

  /**
   * Execute all auto-level safe fixes.
   * Returns a summary of what was fixed.
   */
  executeSafeFixes(): { fixedCount: number; details: string[] } {
    const engine = new DiagnosisEngine(this.db, this.centerPath)
    return engine.executeSafeFixes()
  }

  // ── Agent Detail (Slice 9) ─────────────────────────────────────

  /**
   * Get full detail for a single agent: skills, unmanaged, applied packs, health issues.
   * Returns null if the agent id is not found.
   *
   * Reference: AgentBro `service.rs` `get_agent_detail()`
   */
  getAgentDetail(agentId: string): AgentDetail | null {
    const row = this.db.conn.prepare(`
      SELECT id, display_name, skills_dir, config_path, mcp_config_path, plugin_dir, version, last_scanned_at
      FROM agents WHERE id = ?
    `).get(agentId) as AgentDetailRow | undefined

    if (!row) return null

    const skills = this.getAgentManagedTargets(agentId)
    const unmanaged = this.getAgentUnmanaged(agentId)
    const appliedPacks = this.getAgentAppliedPacks(agentId)
    const healthIssues = this.getAgentHealthIssues(agentId)
    const pluginDir = row.plugin_dir ?? pluginCachePathForAgent(agentId)

    return {
      id: row.id,
      displayName: row.display_name,
      skillsDir: row.skills_dir,
      configPath: row.config_path,
      pluginDir,
      version: row.version,
      lastScannedAt: row.last_scanned_at,
      skills,
      unmanaged,
      appliedPacks,
      healthIssues,
      mcpServers: readMcpServers(agentId),
      plugins: readPlugins(agentId),
    }
  }

  /**
   * Scan a single agent and return updated detail.
   * Delegates to scanAgentInventory to refresh the unmanaged items,
   * refreshes the agent CLI version, then returns detail.
   */
  async scanAgentDetail(agentId: string): Promise<AgentDetail | null> {
    this.scanAgentInventory(agentId)
    const version = await detectAgentVersion(agentId)
    if (version) this.setAgentVersion(agentId, version)
    return this.getAgentDetail(agentId)
  }

  /** Get unmanaged items for a specific agent. */
  private getAgentUnmanaged(agentId: string): UnmanagedItemDto[] {
    const rows = this.db.conn.prepare(`
      SELECT id, item_type, agent_id, path, inferred_skill_id, hash, reason, first_seen_at, last_seen_at
      FROM unmanaged_items WHERE agent_id = ?
      ORDER BY last_seen_at DESC
    `).all(agentId) as UnmanagedRow[]

    return rows.map((r) => ({
      id: r.id,
      itemType: r.item_type as UnmanagedItemDto['itemType'],
      agentId: r.agent_id,
      path: r.path,
      inferredSkillId: r.inferred_skill_id,
      hash: r.hash,
      reason: r.reason,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
    }))
  }

  /** Get packs applied to a specific agent. */
  private getAgentAppliedPacks(agentId: string): SkillPackSummary[] {
    const packIds = this.db.conn.prepare(`
      SELECT DISTINCT c.pack_id
      FROM skill_target_claims c
      JOIN skill_targets t ON t.id = c.target_id
      WHERE t.agent_id = ? AND c.pack_id IS NOT NULL
    `).all(agentId) as Array<{ pack_id: string }>

    if (packIds.length === 0) return []

    const allPacks = this.listPacks()
    const packIdSet = new Set(packIds.map((p) => p.pack_id))
    return allPacks.filter((p) => packIdSet.has(p.id))
  }

  /** Get health issues for a specific agent. */
  private getAgentHealthIssues(agentId: string): DiagnosisIssue[] {
    const rows = this.db.conn.prepare(`
      SELECT DISTINCT d.id, d.issue_type, d.severity, d.entity_type, d.entity_id, d.title, d.detail, d.fix_kind, d.payload_json, d.created_at, d.resolved_at
      FROM diagnosis_issues d
      WHERE d.resolved_at IS NULL AND (
        (d.entity_type = 'agent' AND d.entity_id = ?)
        OR (d.entity_type = 'target' AND d.entity_id IN (
          SELECT id FROM skill_targets WHERE agent_id = ?
        ))
        OR d.payload_json LIKE ?
      )
      ORDER BY
        CASE d.severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
        d.created_at DESC
    `).all(agentId, agentId, `%"agentId":"${agentId}"%`) as IssueRow[]

    return rows.map((r) => ({
      id: r.id,
      issueType: r.issue_type,
      severity: r.severity as DiagnosisIssue['severity'],
      entityType: r.entity_type as DiagnosisIssue['entityType'],
      entityId: r.entity_id,
      title: r.title,
      detail: r.detail,
      fixKind: r.fix_kind as DiagnosisIssue['fixKind'],
      payloadJson: r.payload_json,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at,
    }))
  }

  // ── Snapshot Export ────────────────────────────────────────────

  /**
   * Export a JSON snapshot of the entire Skill Manager state.
   */
  exportSnapshot(): SkillManagerSnapshot {
    return exportSnapshot(this.db, this.centerPath)
  }

  /**
   * Write a skill_target row and a direct claim row.
   */
  private writeTargetAndClaim(
    skillId: string,
    agentId: string,
    targetPath: string,
    installMode: InstallMode,
    actualMode: 'link' | 'copy',
    sourceHash: string
  ): void {
    const now = nowIso()
    const targetId = `${skillId}__${agentId}`

    this.db.transaction((tx) => {
      // Upsert target
      tx.prepare(`
        INSERT INTO skill_targets (id, skill_id, agent_id, target_path, install_mode, actual_mode, source_hash, current_hash, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'ok', ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          install_mode = excluded.install_mode,
          actual_mode = excluded.actual_mode,
          source_hash = excluded.source_hash,
          status = 'ok',
          updated_at = excluded.updated_at
      `).run(targetId, skillId, agentId, targetPath, installMode, actualMode, sourceHash, now, now)

      // Upsert direct claim (UNIQUE on target_id + claim_type + pack_id)
      tx.prepare(`
        INSERT INTO skill_target_claims (id, target_id, claim_type, pack_id, created_at)
        VALUES (?, ?, 'direct', NULL, ?)
        ON CONFLICT(target_id, claim_type, pack_id) DO NOTHING
      `).run(`${targetId}__direct`, targetId, now)
    })
  }

  // ── Agent Scan & Adopt (Slice 5) ────────────────────────────────

  /**
   * Scan an agent's skills directory for managed / unmanaged / conflict items.
   * Wipes and rewrites the agent's unmanaged_items rows with fresh discoveries.
   *
   * Semantics (Reference: AgentBro `service.rs` `scan_one_agent_into_db`):
   * - Roots come from the agent registry (multi-root for OpenClaw); the shared
   *   `~/.agents/skills` root is skipped for agents that inherit it — it is
   *   scanned separately as the `agents` pseudo-agent.
   * - Discovery only recurses for `openclaw` and the shared `.agents` root;
   *   every other agent scans one level. Hidden entries are always skipped.
   * - Skill id = sanitized frontmatter `name`, else sanitized dir name.
   * - One item per skill id per agent scan.
   * - Managed = a skill_targets row exists with this exact target path.
   */
  scanAgentInventory(agentId: string): AgentInventoryScanResult {
    this.scanOneAgentIntoDb(agentId)
    // Agents that inherit the shared .agents dir also refresh the pseudo-agent.
    if (inheritsSharedAgentsSkills(agentId) && agentId !== 'agents') {
      this.scanOneAgentIntoDb('agents')
    }
    return this.buildAgentInventoryScanResult(agentId)
  }

  /** Scan one agent's roots into the DB without touching related agents. */
  private scanOneAgentIntoDb(agentId: string): { managed: number; unmanaged: number; readOnly: number } {
    const agentRow = this.db.conn.prepare(
      'SELECT id, display_name, skills_dir FROM agents WHERE id = ?'
    ).get(agentId) as { id: string; display_name: string; skills_dir: string | null } | undefined

    if (!agentRow) {
      throw new Error(`Agent not found: ${agentId}`)
    }

    const registryRoots = agentSkillDirs(agentId)
    const skillsDir = agentRow.skills_dir ?? ''
    // Registry roots apply when the DB dir still matches the registry primary;
    // a diverging DB dir (tests, custom agents) is scanned on its own.
    const primaryMatchesRegistry = Boolean(
      skillsDir && registryRoots[0] && path.resolve(skillsDir) === path.resolve(registryRoots[0]),
    )
    const candidateRoots = registryRoots.length > 0 && primaryMatchesRegistry
      ? [skillsDir, ...registryRoots.slice(1)]
      : [skillsDir]
    const scanRoots = candidateRoots.filter((value, index, values) => {
      if (!value || values.indexOf(value) !== index) return false
      return true
    })

    const sharedRoot = path.resolve(sharedSkillsDir())
    const recursive = agentId === 'openclaw' || agentId === 'agents'
    const includeDependencyDirs = agentId === 'agents'

    // Managed targets are keyed by path, but only count while the on-disk
    // target still has the recorded shape. A link that was replaced by a
    // copied directory is an unmanaged agent skill and must be reclassified.
    const managedTargets = this.getAgentManagedTargets(agentId)
    const managedByPath = new Set<string>()
    const staleTargetIds = new Set<string>()
    for (const target of managedTargets) {
      if (this.isManagedTargetCurrent(target.skillId, target.targetPath, target.actualMode)) {
        managedByPath.add(normalizePathKey(target.targetPath))
      } else if (pathExists(target.targetPath)) {
        // Keep missing targets for diagnosis; an existing skill directory with
        // the wrong shape is safe to hand back to the unmanaged pipeline.
        staleTargetIds.add(target.id)
      }
    }

    // Center library skill IDs and hashes for classification.
    const centerSkills = this.db.conn.prepare(
      'SELECT id, current_hash FROM skills'
    ).all() as Array<{ id: string; current_hash: string }>
    const centerSkillMap = new Map(centerSkills.map((s) => [s.id, s.current_hash]))

    const readOnlyRoots = readOnlyAgentSkillDirs(agentId).map((p) => path.resolve(p))

    const now = nowIso()
    let managed = 0
    let unmanaged = 0
    let readOnly = 0
    const seenSkillIds = new Set<string>()
    const insertStmt = this.db.conn.prepare(`
      INSERT OR REPLACE INTO unmanaged_items (id, item_type, agent_id, path, inferred_skill_id, hash, reason, first_seen_at, last_seen_at)
      VALUES (?, 'agent_skill', ?, ?, ?, ?, ?, ?, ?)
    `)

    // Wipe stale unmanaged rows for this agent, then re-detect.
    this.db.conn.prepare('DELETE FROM unmanaged_items WHERE agent_id = ?').run(agentId)

    for (const scanRoot of scanRoots) {
      if (inheritsSharedAgentsSkills(agentId) && path.resolve(scanRoot) === sharedRoot) {
        continue
      }
      try {
        if (!fs.statSync(scanRoot).isDirectory()) continue
      } catch {
        continue
      }

      for (const skillPath of discoverAgentSkillPaths(scanRoot, recursive, includeDependencyDirs)) {
        const inferred = inferSkillId(skillPath)
        if (seenSkillIds.has(inferred)) continue
        seenSkillIds.add(inferred)

        if (managedByPath.has(normalizePathKey(skillPath))) {
          managed += 1
          continue
        }

        const centerKnown = centerSkillMap.has(inferred)
        const resolvedPath = path.resolve(skillPath)
        const pathIsReadOnly = readOnlyRoots.some(
          (root) => resolvedPath === root || resolvedPath.startsWith(root + path.sep),
        )
        const reason = pathIsReadOnly
          ? 'agent_builtin_read_only'
          : resolvedPath === sharedRoot || resolvedPath.startsWith(sharedRoot + path.sep)
            ? 'shared_agents_directory'
            : centerKnown
              ? 'same_name_as_center_skill'
              : 'not_in_center_library'

        if (pathIsReadOnly) {
          readOnly += 1
        } else {
          unmanaged += 1
        }

        insertStmt.run(
          unmanagedItemId(agentId, skillPath),
          agentId,
          skillPath,
          inferred,
          hashDir(skillPath),
          reason,
          now,
          now
        )
      }
    }

    if (agentId === 'workbuddy') {
      this.cleanupWorkbuddyMarketplaceUnmanaged()
    }

    if (staleTargetIds.size > 0) {
      const removeStmt = this.db.conn.prepare('DELETE FROM skill_targets WHERE id = ?')
      for (const targetId of staleTargetIds) removeStmt.run(targetId)
    }

    this.db.conn.prepare('UPDATE agents SET last_scanned_at = ? WHERE id = ?').run(now, agentId)

    return { managed, unmanaged, readOnly }
  }

  /** Check whether a persisted target still matches its recorded install mode. */
  private isManagedTargetCurrent(skillId: string, targetPath: string, actualMode: string): boolean {
    if (!pathExists(targetPath) || !isSkillDir(targetPath)) return false

    if (actualMode === 'link') {
      if (!isSymlink(targetPath)) return false
      const center = this.db.conn.prepare(
        'SELECT center_path FROM skills WHERE id = ?'
      ).get(skillId) as { center_path: string } | undefined
      if (!center) return false
      try {
        return normalizePathKey(fs.realpathSync(targetPath)) === normalizePathKey(fs.realpathSync(center.center_path))
      } catch {
        return false
      }
    }

    // Copy targets are managed as long as the copied skill directory remains
    // in place; content drift is handled by the existing copy diagnostics.
    return actualMode === 'copy' && !isSymlink(targetPath)
  }

  /**
   * Build the legacy scan result (managed targets + unmanaged/conflict items)
   * from current DB state. Conflicts are classified at read time, matching
   * AgentBro `list_agent_skill_inventory`: center has the same id and a
   * different hash.
   */
  private buildAgentInventoryScanResult(agentId: string): AgentInventoryScanResult {
    const managedTargets = this.getAgentManagedTargets(agentId)
    const rows = this.getAgentUnmanaged(agentId)
    const centerSkills = this.db.conn.prepare(
      'SELECT id, current_hash FROM skills'
    ).all() as Array<{ id: string; current_hash: string }>
    const centerSkillMap = new Map(centerSkills.map((s) => [s.id, s.current_hash]))

    const unmanaged: UnmanagedItemDto[] = []
    const conflicts: UnmanagedItemDto[] = []
    for (const item of rows) {
      if (item.reason === 'agent_builtin_read_only') {
        unmanaged.push(item)
        continue
      }
      const skillId = item.inferredSkillId ?? path.basename(item.path)
      const centerHash = centerSkillMap.get(skillId)
      if (centerHash !== undefined && item.hash !== null && centerHash !== item.hash) {
        conflicts.push(item)
      } else {
        unmanaged.push(item)
      }
    }

    return { agentId, managed: managedTargets, unmanaged, conflicts }
  }

  /**
   * Aggregated per-agent inventory for the Agent sync view.
   * Managed items come from skill_targets; unmanaged rows are classified at
   * read time against the center library.
   * Reference: AgentBro `service.rs` `list_agent_skill_inventory`.
   */
  listAgentSkillInventory(): AgentSkillInventoryAgent[] {
    const agents = this.listAgents()
    const centerSkills = this.db.conn.prepare(
      'SELECT id, current_hash FROM skills'
    ).all() as Array<{ id: string; current_hash: string }>
    const centerHashes = new Map(centerSkills.map((s) => [s.id, s.current_hash]))

    const itemsByAgent = new Map<string, AgentSkillInventoryItem[]>()

    const targetRows = this.db.conn.prepare(`
      SELECT t.id, t.agent_id, t.skill_id, COALESCE(s.name, t.skill_id) AS name, t.target_path,
             t.actual_mode, t.status, t.current_hash
      FROM skill_targets t LEFT JOIN skills s ON s.id = t.skill_id
      ORDER BY t.agent_id, t.target_path
    `).all() as Array<{
      id: string
      agent_id: string
      skill_id: string
      name: string
      target_path: string
      actual_mode: string
      status: string
      current_hash: string | null
    }>
    for (const row of targetRows) {
      const items = itemsByAgent.get(row.agent_id) ?? []
      items.push({
        id: row.id,
        agentId: row.agent_id,
        skillId: row.skill_id,
        name: row.name,
        path: row.target_path,
        managed: true,
        readOnly: false,
        canImport: false,
        status: row.status,
        reason: null,
        targetId: row.id,
        actualMode: row.actual_mode as 'link' | 'copy',
        hash: row.current_hash,
      })
      itemsByAgent.set(row.agent_id, items)
    }

    for (const item of this.listUnmanaged()) {
      if (!item.agentId) continue
      if (item.itemType !== 'skill_dir' && item.itemType !== 'agent_skill') continue
      const skillId = item.inferredSkillId?.trim() || sanitizeBasename(item.path)
      const centerHash = centerHashes.get(skillId) ?? null
      const isReadOnly = item.reason === 'agent_builtin_read_only'

      // Delegate classification to the single-source-of-truth pure function.
      const classification = classifyTarget({
        managed: false,
        readOnly: isReadOnly,
        centerHash,
        itemHash: item.hash,
      })

      const items = itemsByAgent.get(item.agentId) ?? []
      items.push({
        id: item.id,
        agentId: item.agentId,
        skillId,
        name: skillId,
        path: item.path,
        managed: false,
        readOnly: isReadOnly,
        canImport: classification.canImport,
        status: classification.status,
        reason: item.reason,
        targetId: null,
        actualMode: null,
        hash: item.hash,
      })
      itemsByAgent.set(item.agentId, items)
    }

    return agents.map((agent) => {
      const items = itemsByAgent.get(agent.id) ?? []
      items.sort((a, b) =>
        Number(a.managed) - Number(b.managed) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
      )
      return {
        agentId: agent.id,
        displayName: agent.displayName,
        iconKey: getBuiltInAgent(agent.id)?.icon ?? agent.id,
        skillsDir: agent.skillsDir,
        installed: agent.installed,
        managedCount: items.filter((item) => item.managed).length,
        unmanagedCount: items.filter((item) => !item.managed && !item.readOnly).length,
        readOnlyCount: items.filter((item) => item.readOnly).length,
        importableCount: items.filter((item) => item.canImport).length,
        items,
      }
    })
  }

  /** Purge workbuddy marketplace rows that AgentBro's scan also excludes. */
  private cleanupWorkbuddyMarketplaceUnmanaged(): void {
    this.db.conn.prepare(
      "DELETE FROM unmanaged_items WHERE agent_id = 'workbuddy' AND path LIKE '%/.workbuddy/skills-marketplace/%'"
    ).run()
  }

  /** Get all managed targets for an agent. */
  private getAgentManagedTargets(agentId: string): SkillTarget[] {
    const rows = this.db.conn.prepare(`
      SELECT id, skill_id, agent_id, target_path, install_mode, actual_mode,
             source_hash, current_hash, status, created_at, updated_at
      FROM skill_targets WHERE agent_id = ?
      ORDER BY created_at
    `).all(agentId) as TargetRow[]

    return rows.map((r) => ({
      id: r.id,
      skillId: r.skill_id,
      agentId: r.agent_id,
      targetPath: r.target_path,
      installMode: r.install_mode as SkillTarget['installMode'],
      actualMode: r.actual_mode as SkillTarget['actualMode'],
      sourceHash: r.source_hash,
      currentHash: r.current_hash,
      status: r.status as SkillTarget['status'],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

}

// ── 外迁命令面（./distribution）──────────────────────────────────

export interface SkillManagerService {
  previewDistribute(skillIds: string[], targetAgentIds: string[], requestedMode: InstallMode): DistributionPreview
  executeDistribute(preview: DistributionPreview): DistributionResult
  deleteTarget(targetId: string): void
  previewAdopt(agentId: string, unmanagedId: string): AdoptPreview
  executeAdopt(agentId: string, unmanagedId: string, option: AdoptOption, renamedId?: string): void
  executeAdoptBatch(items: AdoptBatchItem[]): AdoptBatchResult
  upsertPack(input: UpsertPackInput): SkillPackDetail
  getPackDetail(packId: string): SkillPackDetail | null
  previewDeletePack(packId: string): DeletePackPreview
  deletePack(packId: string): void
  previewApplyPack(packId: string, targetAgentIds: string[], requestedMode: InstallMode): DistributionPreview
  executeApplyPack(packId: string, targetAgentIds: string[], requestedMode: InstallMode): DistributionResult
  previewRemovePackFromAgent(packId: string, agentId: string): RemovePackFromAgentPreview
  removePackFromAgent(packId: string, agentId: string): RemovePackFromAgentResult
  previewSyncCopy(targetId: string): CopySyncPreview
  executeSyncCopy(targetId: string, action: CopySyncAction): CopySyncResult
  previewCopyTargetDiff(targetId: string): CopyTargetDiffPreview
}

Object.assign(SkillManagerService.prototype, distributionMethods)

function unmanagedItemId(agentId: string, itemPath: string): string {
  const digest = crypto.createHash('sha1').update(itemPath).digest('hex').slice(0, 16)
  return `unm-${agentId}-${digest}`
}
