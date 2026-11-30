/**
 * Agent 注册表、详情、健康问题与技能清单扫描/采纳相关命令（从 service/index.ts 拆出）。
 *
 * 依赖 db 与 center 的 listPacks / listUnmanaged；实现通过 Object.assign
 * 挂到 SkillManagerService.prototype 上。
 */
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { Db } from '../db'
import { hashDir, isSkillDir, nowIso, discoverAgentSkillPaths, inferSkillId, isSymlink, normalizePathKey, pathExists, sanitizeBasename } from '../fsutil'
import { readMcpServers, readPlugins } from '../agentConfigReaders'
import type { AgentRow, AgentDetailRow, TargetBadgeRow, UnmanagedRow, IssueRow, TargetRow } from '../rows'
import { classifyTarget } from '@/lib/targetClassifier'
import { agentSkillDirs, getBuiltInAgent, inheritsSharedAgentsSkills, pluginCachePathForAgent, readOnlyAgentSkillDirs, sharedSkillsDir } from '../agentRegistry'
import { detectAgentVersion } from '../agentVersions'
import type { AgentSummary, SkillPackSummary, SkillSummary, DiagnosisIssue, UnmanagedItemDto, SkillTarget, AgentInventoryScanResult, AgentDetail, AgentSkillInventoryAgent, AgentSkillInventoryItem } from '@/types/skillManagerV2'

export interface AgentsInternals {
  readonly db: Db
  listPacks(): SkillPackSummary[];
  listUnmanaged(): UnmanagedItemDto[];
  listAgents(): AgentSummary[];
  isAgentInstalled(row: AgentRow): boolean;
  refreshAgentVersions(): Promise<void>;
  setAgentVersion(agentId: string, version: string): void;
  getAgentBadges(skillId: string): SkillSummary['agentBadges'];
  getAgentDetail(agentId: string): AgentDetail | null;
  scanAgentDetail(agentId: string): Promise<AgentDetail | null>;
  getAgentUnmanaged(agentId: string): UnmanagedItemDto[];
  getAgentAppliedPacks(agentId: string): SkillPackSummary[];
  getAgentHealthIssues(agentId: string): DiagnosisIssue[];
  scanAgentInventory(agentId: string): AgentInventoryScanResult;
  scanOneAgentIntoDb(agentId: string): { managed: number; unmanaged: number; readOnly: number };
  isManagedTargetCurrent(skillId: string, targetPath: string, actualMode: string): boolean;
  buildAgentInventoryScanResult(agentId: string): AgentInventoryScanResult;
  listAgentSkillInventory(): AgentSkillInventoryAgent[];
  cleanupWorkbuddyMarketplaceUnmanaged(): void;
  getAgentManagedTargets(agentId: string): SkillTarget[];
}

export const agentsMethods = {

  listAgents(this: AgentsInternals, ): AgentSummary[] {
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
  },

  isAgentInstalled(this: AgentsInternals, row: AgentRow): boolean {
    const candidates = [
      row.skills_dir,
      row.config_path,
      row.mcp_config_path,
      pluginCachePathForAgent(row.id),
    ].filter((value): value is string => Boolean(value))
    return candidates.some((candidate) => pathExists(candidate))
      || row.managed_count > 0
      || row.unmanaged_count > 0
  },

  /**
   * Detect and persist CLI versions for all installed agents (parallel, best-effort).
   * Reference: AgentBro `programs.rs` `build_agent_list`.
   */
  async refreshAgentVersions(this: AgentsInternals, ): Promise<void> {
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
  },

  /** Persist a detected CLI version for an agent. */
  setAgentVersion(this: AgentsInternals, agentId: string, version: string): void {
    this.db.conn.prepare('UPDATE agents SET version = ? WHERE id = ?').run(version, agentId)
  },

  getAgentBadges(this: AgentsInternals, skillId: string): SkillSummary['agentBadges'] {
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
  },

  // ── Agent Detail (Slice 9) ─────────────────────────────────────

  /**
   * Get full detail for a single agent: skills, unmanaged, applied packs, health issues.
   * Returns null if the agent id is not found.
   *
   * Reference: AgentBro `service.rs` `get_agent_detail()`
   */
  getAgentDetail(this: AgentsInternals, agentId: string): AgentDetail | null {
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
  },

  /**
   * Scan a single agent and return updated detail.
   * Delegates to scanAgentInventory to refresh the unmanaged items,
   * refreshes the agent CLI version, then returns detail.
   */
  async scanAgentDetail(this: AgentsInternals, agentId: string): Promise<AgentDetail | null> {
    this.scanAgentInventory(agentId)
    const version = await detectAgentVersion(agentId)
    if (version) this.setAgentVersion(agentId, version)
    return this.getAgentDetail(agentId)
  },

  /** Get unmanaged items for a specific agent. */
  getAgentUnmanaged(this: AgentsInternals, agentId: string): UnmanagedItemDto[] {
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
  },

  /** Get packs applied to a specific agent. */
  getAgentAppliedPacks(this: AgentsInternals, agentId: string): SkillPackSummary[] {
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
  },

  /** Get health issues for a specific agent. */
  getAgentHealthIssues(this: AgentsInternals, agentId: string): DiagnosisIssue[] {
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
  },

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
  scanAgentInventory(this: AgentsInternals, agentId: string): AgentInventoryScanResult {
    this.scanOneAgentIntoDb(agentId)
    // Agents that inherit the shared .agents dir also refresh the pseudo-agent.
    if (inheritsSharedAgentsSkills(agentId) && agentId !== 'agents') {
      this.scanOneAgentIntoDb('agents')
    }
    return this.buildAgentInventoryScanResult(agentId)
  },

  /** Scan one agent's roots into the DB without touching related agents. */
  scanOneAgentIntoDb(this: AgentsInternals, agentId: string): { managed: number; unmanaged: number; readOnly: number } {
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
  },

  /** Check whether a persisted target still matches its recorded install mode. */
  isManagedTargetCurrent(this: AgentsInternals, skillId: string, targetPath: string, actualMode: string): boolean {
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
  },

  /**
   * Build the legacy scan result (managed targets + unmanaged/conflict items)
   * from current DB state. Conflicts are classified at read time, matching
   * AgentBro `list_agent_skill_inventory`: center has the same id and a
   * different hash.
   */
  buildAgentInventoryScanResult(this: AgentsInternals, agentId: string): AgentInventoryScanResult {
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
  },

  /**
   * Aggregated per-agent inventory for the Agent sync view.
   * Managed items come from skill_targets; unmanaged rows are classified at
   * read time against the center library.
   * Reference: AgentBro `service.rs` `list_agent_skill_inventory`.
   */
  listAgentSkillInventory(this: AgentsInternals, ): AgentSkillInventoryAgent[] {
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
  },

  /** Purge workbuddy marketplace rows that AgentBro's scan also excludes. */
  cleanupWorkbuddyMarketplaceUnmanaged(this: AgentsInternals, ): void {
    this.db.conn.prepare(
      "DELETE FROM unmanaged_items WHERE agent_id = 'workbuddy' AND path LIKE '%/.workbuddy/skills-marketplace/%'"
    ).run()
  },

  /** Get all managed targets for an agent. */
  getAgentManagedTargets(this: AgentsInternals, agentId: string): SkillTarget[] {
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
  },

}

function unmanagedItemId(agentId: string, itemPath: string): string {
  const digest = crypto.createHash('sha1').update(itemPath).digest('hex').slice(0, 16)
  return `unm-${agentId}-${digest}`
}
