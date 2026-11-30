/**
 * Center 技能库：概览、扫描、详情、增删、诊断与快照（从 service/index.ts 拆出）。
 *
 * 依赖 db / centerPath / installer，并与 agents 命令簇互相调用；实现通过
 * Object.assign 挂到 SkillManagerService.prototype 上。
 */
import * as fs from 'fs'
import * as path from 'path'
import { Db, SCHEMA_VERSION } from '../db'
import { hashDir, isIgnoredEntry, isSkillDir, nowIso, readFrontmatter, buildFileTree, removePath, expandTilde, inferSkillId, pathExists } from '../fsutil'
import type { SkillRow, PackRow, UnmanagedRow, IssueRow, SkillDetailRow, SourceRow, TargetRow, ClaimRow } from '../rows'
import { scanCenterLibrary } from '../scanner'
import { SkillInstaller } from '../skillInstaller'
import { DiagnosisEngine } from '../diagnosis'
import { exportSnapshot, SkillManagerSnapshot } from '../snapshot'
import type { AgentSummary, SkillManagerOverview, SkillManagerSettings, SkillPackSummary, SkillSummary, DiagnosisIssue, UnmanagedItemDto, SkillManagerMetrics, SkillDetail, SkillSource, SkillTarget, SkillTargetClaim, DeleteCenterSkillPreview, AddCenterSkillInput, AddCenterSkillCandidate, AddCenterSkillPreview, AddCenterSkillDecision, AddCenterSkillResult, SourceType, InstallMode, AgentInventoryScanResult } from '@/types/skillManagerV2'

export interface CenterInternals {
  readonly db: Db
  readonly centerPath: string
  readonly installer: SkillInstaller
  getAgentBadges(skillId: string): SkillSummary['agentBadges'];
  getSettings(): SkillManagerSettings;
  listAgents(): AgentSummary[];
  scanAgentInventory(agentId: string): AgentInventoryScanResult;
  listCenterSkills(): SkillSummary[];
  listPacks(): SkillPackSummary[];
  listUnmanaged(): UnmanagedItemDto[];
  listDiagnosisIssues(): DiagnosisIssue[];
  getOverview(): SkillManagerOverview;
  refresh(): SkillManagerOverview;
  initScan(): SkillManagerOverview;
  scanAllAgentsIntoDb(): void;
  scanCenterLibraryInternal(): void;
  getDbPath(): string;
  getCenterPath(): string;
  getSchemaVersion(): number;
  getTableNames(): string[];
  getDb(): Db;
  getSkillDetail(skillId: string): SkillDetail | null;
  getSkillSource(skillId: string): SkillSource | null;
  getSkillTargets(skillId: string): SkillTarget[];
  getSkillTargetClaims(skillId: string): SkillTargetClaim[];
  previewDeleteCenterSkill(skillId: string): DeleteCenterSkillPreview | null;
  executeDeleteCenterSkill(skillId: string): void;
  previewAddCenterSkill(input: AddCenterSkillInput): AddCenterSkillPreview;
  executeAddCenterSkill(input: AddCenterSkillInput, decisions: AddCenterSkillDecision[]): AddCenterSkillResult;
  resolveSkillDirs(srcPath: string, multi: boolean): string[];
  scanSubDirsForSkills(parentDir: string): string[];
  sourcesMatchForCandidate(input: AddCenterSkillInput, sourceDir: string, existing: { source_type: string; source_uri: string | null } | undefined): boolean;
  writeSkillToCenter(skillId: string, sourceDir: string, input: AddCenterSkillInput): void;
  recordSourceAfterWrite(skillId: string, destPath: string, sourceDir: string, input: AddCenterSkillInput): void;
  runDiagnosis(): DiagnosisIssue[];
  executeSafeFixes(): { fixedCount: number; details: string[] };
  exportSnapshot(): SkillManagerSnapshot;
}

export const centerMethods = {
  // ── Skills ──────────────────────────────────────────────────────

  listCenterSkills(this: CenterInternals, ): SkillSummary[] {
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
  },

  // ── Packs ───────────────────────────────────────────────────────

  listPacks(this: CenterInternals, ): SkillPackSummary[] {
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
  },

  // ── Unmanaged ───────────────────────────────────────────────────

  listUnmanaged(this: CenterInternals, ): UnmanagedItemDto[] {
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
  },

  // ── Diagnosis issues ────────────────────────────────────────────

  listDiagnosisIssues(this: CenterInternals, ): DiagnosisIssue[] {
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
  },

  // ── Overview ────────────────────────────────────────────────────

  getOverview(this: CenterInternals, ): SkillManagerOverview {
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
  },

  // ── Refresh ─────────────────────────────────────────────────────

  /**
   * Full scan: scan center library directory for skills, update DB,
   * then re-scan every agent directory so unmanaged rows stay fresh.
   * Reference: AgentBro `service.rs` `refresh()` = scan_center_into_db + scan_all_agents_into_db.
   */
  refresh(this: CenterInternals, ): SkillManagerOverview {
    this.scanCenterLibraryInternal()
    this.scanAllAgentsIntoDb()
    return this.getOverview()
  },

  /**
   * Startup scan: center library only (fast). The full agent scan is heavier
   * (hashes every discovered skill dir) and runs in the background after init,
   * mirroring AgentBro's `startupScan` behavior.
   */
  initScan(this: CenterInternals, ): SkillManagerOverview {
    this.scanCenterLibraryInternal()
    return this.getOverview()
  },

  /**
   * Re-scan every registered agent's skill directories into the DB.
   * Each agent scan wipes and rewrites its unmanaged rows.
   */
  scanAllAgentsIntoDb(this: CenterInternals, ): void {
    const rows = this.db.conn
      .prepare('SELECT id FROM agents ORDER BY id')
      .all() as Array<{ id: string }>
    for (const row of rows) {
      this.scanAgentInventory(row.id)
    }
  },

  /**
   * Scan the center library directory for skill subdirectories.
   * Add new skills to DB, update existing ones.
   * Delegates to scanner.ts.
   */
  scanCenterLibraryInternal(this: CenterInternals, ): void {
    scanCenterLibrary(this.db, this.centerPath)
  },

  // ── Database info ───────────────────────────────────────────────

  getDbPath(this: CenterInternals, ): string {
    return this.db.conn.name
  },

  getCenterPath(this: CenterInternals, ): string {
    return this.centerPath
  },

  getSchemaVersion(this: CenterInternals, ): number {
    return SCHEMA_VERSION
  },

  getTableNames(this: CenterInternals, ): string[] {
    return this.db.listTables()
  },

  /** Get the underlying Db instance (for tests). */
  getDb(this: CenterInternals, ): Db {
    return this.db
  },

  // ── Skill Detail (Slice 2) ─────────────────────────────────────

  /**
   * Get full detail for a single skill: frontmatter, source, targets, claims, file tree.
   * Returns null if the skill id is not found in the DB.
   */
  getSkillDetail(this: CenterInternals, skillId: string): SkillDetail | null {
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
  },

  getSkillSource(this: CenterInternals, skillId: string): SkillSource | null {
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
  },

  getSkillTargets(this: CenterInternals, skillId: string): SkillTarget[] {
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
  },

  getSkillTargetClaims(this: CenterInternals, skillId: string): SkillTargetClaim[] {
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
  },

  // ── Delete Center Skill (Slice 2) ──────────────────────────────

  /**
   * Preview deleting a center library skill.
   * Returns the skill info and any affected agent targets.
   * Returns null if the skill id is not found.
   */
  previewDeleteCenterSkill(this: CenterInternals, skillId: string): DeleteCenterSkillPreview | null {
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
  },

  /**
   * Execute deletion of a center library skill.
   * Removes: DB record (skills, skill_sources, skill_targets, skill_target_claims via cascade),
   *          filesystem directory, and every managed agent install (Revoke — see ADR 0016).
   * Throws if the skill id is not found.
   */
  executeDeleteCenterSkill(this: CenterInternals, skillId: string): void {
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
  },

  // ── Add Center Skill (Slice 3) ──────────────────────────────────

  /**
   * Preview adding an external skill to the center library.
   * Validates the source, computes hashes, and detects conflicts.
   *
   * Reference: AgentBro `service.rs` `preview_add_center_skill()`
   */
  previewAddCenterSkill(this: CenterInternals, input: AddCenterSkillInput): AddCenterSkillPreview {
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
  },

  /**
   * Execute adding an external skill to the center library.
   * Processes decisions for blocked items, copies files, records sources.
   *
   * Reference: AgentBro `service.rs` `execute_add_center_skill()`
   */
  executeAddCenterSkill(this: CenterInternals, 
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
  },

  // ── Add Center Skill helpers ────────────────────────────────────

  /**
   * Resolve which directories to process from the source path.
   * If multi is true, scan all subdirectories that are valid skill dirs.
   * If the source itself is a skill dir, use it directly.
   * Otherwise, scan subdirectories for skill dirs.
   */
  resolveSkillDirs(this: CenterInternals, srcPath: string, multi: boolean): string[] {
    if (multi) {
      return this.scanSubDirsForSkills(srcPath)
    }

    if (isSkillDir(srcPath)) {
      return [srcPath]
    }

    // Not a skill dir itself — try scanning subdirectories
    return this.scanSubDirsForSkills(srcPath)
  },

  /** Scan immediate subdirectories for valid skill directories. */
  scanSubDirsForSkills(this: CenterInternals, parentDir: string): string[] {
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
  },

  /**
   * Check if the input source matches the existing DB source for a candidate.
   * Same source means same source_type AND (same source_uri OR same hash if no URI).
   */
  sourcesMatchForCandidate(this: CenterInternals, 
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
  },

  /**
   * Write a skill from sourceDir into the center library at centerPath/skillId.
   * Overwrites existing directory if present, then records the source.
   */
  writeSkillToCenter(this: CenterInternals, 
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
  },

  /**
   * Record/update the skill and source rows in the DB after writing to disk.
   */
  recordSourceAfterWrite(this: CenterInternals, 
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
  },

  // ── Diagnosis (Slice 8) ────────────────────────────────────────

  /**
   * Run a full diagnosis scan: clear old issues, detect new ones, persist to DB.
   * Returns the list of new issues found.
   *
   * Reference: AgentBro `src-tauri/src/skills/v2/diagnosis.rs` `run()`
   */
  runDiagnosis(this: CenterInternals, ): DiagnosisIssue[] {
    const engine = new DiagnosisEngine(this.db, this.centerPath)
    return engine.run()
  },

  /**
   * Execute all auto-level safe fixes.
   * Returns a summary of what was fixed.
   */
  executeSafeFixes(this: CenterInternals, ): { fixedCount: number; details: string[] } {
    const engine = new DiagnosisEngine(this.db, this.centerPath)
    return engine.executeSafeFixes()
  },

  // ── Snapshot Export ────────────────────────────────────────────

  /**
   * Export a JSON snapshot of the entire Skill Manager state.
   */
  exportSnapshot(this: CenterInternals, ): SkillManagerSnapshot {
    return exportSnapshot(this.db, this.centerPath)
  },

  /**
   * Write a skill_target row and a direct claim row.
   */
}
