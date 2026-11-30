/**
 * Skill Manager V2 — Core Service
 *
 * bootstrap(): Ensure directories + DB exist, seed built-in agents.
 * getOverview(): Return SkillManagerOverview DTO.
 * refresh(): Full scan of center library + known agent directories.
 *
 * Reference: AgentBro `src-tauri/src/skills/v2/service.rs`
 */

import * as fs from 'fs'
import * as path from 'path'
import { Db } from '../db'
import { defaultCenterPath, defaultSqlitePath, hashDirContents, isSkillDir, nowIso, inspectPath } from '../fsutil'
import { SkillInstaller } from '../skillInstaller'
import { BUNDLED_SKILLS, bundledSourceUri, readBundledSeedState, writeBundledSeedState, BundledSeedState } from '../bundledSkills'
import { getBuiltInAgents } from '../agentRegistry'
import { SkillManagerSnapshot } from '../snapshot'
import type { AgentSummary, SkillManagerOverview, SkillManagerSettings, SkillPackSummary, SkillPackDetail, SkillSummary, DiagnosisIssue, UnmanagedItemDto, SkillDetail, DeleteCenterSkillPreview, AddCenterSkillInput, AddCenterSkillPreview, AddCenterSkillDecision, AddCenterSkillResult, InstallMode, DistributionPreview, DistributionResult, AdoptOption, AdoptPreview, AdoptBatchItem, AdoptBatchResult, AgentInventoryScanResult, UpsertPackInput, RemovePackFromAgentPreview, RemovePackFromAgentResult, DeletePackPreview, CopySyncPreview, CopySyncResult, CopySyncAction, CopyTargetDiffPreview, AgentDetail, AgentSkillInventoryAgent } from '@/types/skillManagerV2'
import { distributionMethods } from './distribution'
import { agentsMethods } from './agents'
import { centerMethods } from './centerLibrary'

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

}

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

export interface SkillManagerService {
  listAgents(): AgentSummary[];
  refreshAgentVersions(): Promise<void>;
  getAgentDetail(agentId: string): AgentDetail | null;
  scanAgentDetail(agentId: string): Promise<AgentDetail | null>;
  scanAgentInventory(agentId: string): AgentInventoryScanResult;
  listAgentSkillInventory(): AgentSkillInventoryAgent[];
}

export interface SkillManagerService {
  listCenterSkills(): SkillSummary[];
  listPacks(): SkillPackSummary[];
  listUnmanaged(): UnmanagedItemDto[];
  listDiagnosisIssues(): DiagnosisIssue[];
  getOverview(): SkillManagerOverview;
  refresh(): SkillManagerOverview;
  initScan(): SkillManagerOverview;
  getDbPath(): string;
  getCenterPath(): string;
  getSchemaVersion(): number;
  getTableNames(): string[];
  getDb(): Db;
  getSkillDetail(skillId: string): SkillDetail | null;
  previewDeleteCenterSkill(skillId: string): DeleteCenterSkillPreview | null;
  executeDeleteCenterSkill(skillId: string): void;
  previewAddCenterSkill(input: AddCenterSkillInput): AddCenterSkillPreview;
  executeAddCenterSkill(input: AddCenterSkillInput, decisions: AddCenterSkillDecision[]): AddCenterSkillResult;
  runDiagnosis(): DiagnosisIssue[];
  executeSafeFixes(): { fixedCount: number; details: string[] };
  exportSnapshot(): SkillManagerSnapshot;
  recordSourceAfterWrite(skillId: string, destPath: string, sourceDir: string, input: AddCenterSkillInput): void;
}

Object.assign(SkillManagerService.prototype, distributionMethods, agentsMethods, centerMethods)
