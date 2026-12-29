<template>
  <div class="ext-panel">
    <header class="panel-header">
      <div>
        <h2 class="panel-title">{{ t('extensions.mcp.title') }}</h2>
        <p class="panel-desc">{{ t('extensions.mcp.description') }}</p>
      </div>
      <button class="primary-btn" @click="handleAdd">
        <Plus :size="14" />
        {{ t('extensions.mcp.addCustom') }}
      </button>
    </header>

    <div class="toolbar">
      <div class="search-box">
        <Search :size="14" />
        <input v-model="search" type="text" :placeholder="t('extensions.mcp.search')" />
      </div>
    </div>

    <div class="panel-scroll">
      <div v-if="mcpStore.loading" class="state-row">
        <Loader2 :size="16" class="spin" />
        <span>{{ t('extensions.common.loading') }}</span>
      </div>

      <template v-else>
        <section v-if="installedItems.length || !query" class="card-section">
          <div class="section-title">
            <span>{{ t('extensions.mcp.installed') }}</span>
            <span class="section-count">{{ installedItems.length }}</span>
          </div>
          <p v-if="!installedItems.length" class="section-empty">{{ t('extensions.mcp.emptyInstalled') }}</p>
          <div v-else class="card-grid">
            <div
              v-for="item in installedItems"
              :key="item.name"
              class="ext-card"
              @click="openDetail(item.name)"
            >
              <div class="card-icon">
                <Plug :size="18" />
              </div>
              <div class="card-body">
                <div class="card-title-row">
                  <span class="card-name">{{ item.name }}</span>
                  <span v-if="item.isPreset" class="local-tag">{{ t('extensions.mcp.presetTag') }}</span>
                </div>
                <p class="card-desc">{{ item.summary || t('extensions.mcp.noCommandOrUrl') }}</p>
              </div>
              <div class="mcp-toggle" @click.stop>
                <span class="mcp-toggle-state" :class="{ off: !item.enabled }">
                  {{ item.enabled ? t('extensions.mcp.enabled') : t('extensions.mcp.disabled') }}
                </span>
                <Loader2
                  v-if="item.isPreset && mcpStore.localizingPresets[item.name]"
                  :size="12"
                  class="spin"
                />
                <label
                  class="switch"
                  :class="{ disabled: mcpStore.loading }"
                  :title="item.enabled ? t('extensions.mcp.disableHint') : t('extensions.mcp.enableHint')"
                >
                  <input
                    type="checkbox"
                    :checked="item.enabled"
                    :disabled="mcpStore.loading"
                    @change="toggleInstalled(item)"
                  />
                  <span class="switch-track" />
                </label>
              </div>
            </div>
          </div>
        </section>

        <section v-if="!isPiEngine && claudeServers.length" class="card-section">
          <div class="section-title">
            <span>{{ t('extensions.mcp.claudeConfig') }}</span>
            <span class="section-count">{{ claudeServers.length }}</span>
          </div>
          <p class="section-hint">
            {{ t('extensions.mcp.claudeConfigHint', { path: mcpStore.claudeState?.path || '~/.claude.json' }) }}
          </p>
          <div class="card-grid">
            <div
              v-for="item in claudeServers"
              :key="item.name"
              class="ext-card"
              @click="openClaudeDetail(item.name)"
            >
              <div class="card-icon">
                <Plug :size="18" />
              </div>
              <div class="card-body">
                <div class="card-title-row">
                  <span class="card-name">{{ item.name }}</span>
                  <span class="local-tag">{{ t(`extensions.mcp.claudeScope.${item.scope}`) }}</span>
                  <span v-if="item.shadowedByManaged" class="local-tag">{{ t('extensions.mcp.shadowedByManaged') }}</span>
                </div>
                <p class="card-desc">{{ claudeSummary(item) || t('extensions.mcp.noCommandOrUrl') }}</p>
              </div>
              <div class="mcp-toggle" @click.stop>
                <span class="mcp-toggle-state" :class="{ off: !item.enabled }">
                  {{ item.enabled ? t('extensions.mcp.enabled') : t('extensions.mcp.disabled') }}
                </span>
                <label
                  class="switch"
                  :class="{ disabled: mcpStore.loading }"
                  :title="item.enabled ? t('extensions.mcp.disableHint') : t('extensions.mcp.enableHint')"
                >
                  <input
                    type="checkbox"
                    :checked="item.enabled"
                    :disabled="mcpStore.loading"
                    @change="toggleClaude(item)"
                  />
                  <span class="switch-track" />
                </label>
              </div>
            </div>
          </div>
        </section>

        <section v-if="isPiEngine && piForeignServers.length" class="card-section">
          <div class="section-title">
            <span>{{ t('extensions.mcp.piConfig') }}</span>
            <span class="section-count">{{ piForeignServers.length }}</span>
          </div>
          <p class="section-hint">
            {{ t('extensions.mcp.piConfigHint', { path: mcpStore.piState?.path || '~/.pi/agent/mcp.json' }) }}
          </p>
          <div class="card-grid">
            <div v-for="server in piForeignServers" :key="server.name" class="ext-card">
              <div class="card-icon">
                <Plug :size="18" />
              </div>
              <div class="card-body">
                <div class="card-title-row">
                  <span class="card-name">{{ server.name }}</span>
                  <span class="local-tag">{{ server.transport }}</span>
                </div>
                <p class="card-desc">{{ server.target || t('extensions.mcp.noCommandOrUrl') }}</p>
                <p v-if="server.invalid" class="card-warn">
                  {{ t(`mcpSettings.piForeignInvalid.${server.invalid}`) }}
                </p>
              </div>
              <div class="mcp-toggle" @click.stop>
                <span class="mcp-toggle-state" :class="{ off: !server.enabled }">
                  {{ server.enabled ? t('extensions.mcp.enabled') : t('extensions.mcp.disabled') }}
                </span>
                <label
                  class="switch"
                  :title="server.enabled ? t('extensions.mcp.disableHint') : t('extensions.mcp.enableHint')"
                >
                  <input
                    type="checkbox"
                    :checked="server.enabled"
                    @change="togglePiForeign(server.name, !server.enabled)"
                  />
                  <span class="switch-track" />
                </label>
              </div>
            </div>
          </div>
        </section>

        <section v-if="isPiEngine && piSkippedItems.length" class="card-section">
          <div class="section-title">
            <span>{{ t('extensions.mcp.piSkipped') }}</span>
            <span class="section-count">{{ piSkippedItems.length }}</span>
          </div>
          <ul class="warn-list">
            <li v-for="item in piSkippedItems" :key="item.key" class="warn-row">
              <span class="warn-name">{{ item.key }}</span>
              <span class="warn-reason">{{ t(`mcpSettings.piSkipReason.${item.reason}`) }}</span>
            </li>
          </ul>
        </section>

        <section v-if="desktopBuiltinItems.length" class="card-section">
          <div class="section-title">
            <span>{{ t('extensions.mcp.builtin') }}</span>
            <span class="section-count">{{ desktopBuiltinItems.length }}</span>
          </div>
          <div class="card-grid">
            <div
              v-for="item in desktopBuiltinItems"
              :key="item.name"
              class="ext-card"
              @click="openDesktopBuiltin(item.name)"
            >
              <div class="card-icon">
                <Plug :size="18" />
              </div>
              <div class="card-body">
                <div class="card-title-row">
                  <span class="card-name">{{ item.name }}</span>
                  <span class="badge installed">{{ t('extensions.mcp.autoLoaded') }}</span>
                </div>
                <p class="card-desc">{{ item.description }}</p>
              </div>
              <span class="local-tag">{{ t('extensions.mcp.toolCount', { count: item.tools.length }) }}</span>
            </div>
          </div>
        </section>

        <section v-if="presetItems.length" class="card-section">
          <div class="section-title">
            <span>{{ t('extensions.mcp.presets') }}</span>
            <span class="section-count">{{ presetItems.length }}</span>
          </div>
          <div class="card-grid">
            <div
              v-for="item in presetItems"
              :key="item.key"
              class="ext-card"
              @click="handleEditBuiltin(item.key)"
            >
              <div class="card-icon">
                <Plug :size="18" />
              </div>
              <div class="card-body">
                <div class="card-title-row">
                  <span class="card-name">{{ item.name }}</span>
                  <span class="badge verified"><BadgeCheck :size="11" /> {{ t('extensions.mcp.verified') }}</span>
                  <span class="local-tag">{{ t('extensions.mcp.localTag') }}</span>
                </div>
                <p class="card-desc">{{ item.description }}</p>
              </div>
              <button
                class="card-add-btn"
                :disabled="mcpStore.loading"
                @click.stop="toggleBuiltin(item.key, true)"
              >
                <Plus :size="12" />
                {{ t('extensions.common.add') }}
              </button>
            </div>
          </div>
        </section>

        <div v-if="!installedItems.length && !desktopBuiltinItems.length && !presetItems.length" class="empty-state">
          <Plug :size="32" />
          <p>{{ t('extensions.mcp.noServers') }}</p>
        </div>
      </template>
    </div>

    <McpServerEditor
      v-model:open="editorOpen"
      :name="editingName"
      :server="editingServer"
      @save="handleSave"
    />

    <Teleport to="body">
      <Transition name="dialog">
        <div v-if="detailName" class="detail-overlay" @click.self="closeDetail">
          <div class="detail-modal">
            <header class="detail-header">
              <div class="detail-icon">
                <Plug :size="18" />
              </div>
              <div class="detail-heading">
                <div class="detail-name-row">
                  <h3>{{ detailName }}</h3>
                  <span class="detail-type">{{ detailSourceLabel }}</span>
                  <span v-if="detailStatus === 'connected'" class="badge installed">
                    {{ t('extensions.mcp.connected') }}
                  </span>
                  <span v-else-if="detailStatus === 'failed'" class="badge muted">
                    {{ t('extensions.mcp.connectionFailed') }}
                  </span>
                  <span v-else-if="detailStatus === 'probing'" class="badge muted">
                    {{ t('extensions.mcp.probing') }}
                  </span>
                </div>
                <p class="detail-desc">{{ detailDescription }}</p>
              </div>
              <div class="detail-header-actions">
                <button class="icon-btn" :title="t('extensions.common.close')" @click="closeDetail">
                  <X :size="16" />
                </button>
              </div>
            </header>

            <div class="detail-body">
              <div v-if="detailTransport || detailCommand" class="detail-meta">
                <div v-if="detailTransport" class="meta-item">
                  <span class="meta-label">{{ t('extensions.mcp.transport') }}</span>
                  <span class="meta-value">{{ detailTransport }}</span>
                </div>
                <div v-if="detailCommand" class="meta-item">
                  <span class="meta-label">{{ t('extensions.mcp.command') }}</span>
                  <code class="meta-code">{{ detailCommand }}</code>
                </div>
              </div>

              <section class="tools-section">
                <div class="tools-header">
                  <div class="tools-title">
                    <Wrench :size="14" />
                    <span>{{ t('extensions.mcp.toolsTitle') }}</span>
                    <span class="section-count">{{ detailTools.length }}</span>
                  </div>
                  <button
                    v-if="detailTarget?.kind === 'installed' || detailTarget?.kind === 'claude'"
                    class="ghost-btn"
                    :disabled="detailProbe?.status === 'probing'"
                    @click="refreshProbe"
                  >
                    <Loader2 v-if="detailProbe?.status === 'probing'" :size="12" class="spin" />
                    <RefreshCw v-else :size="12" />
                    {{ t('extensions.mcp.refreshTools') }}
                  </button>
                </div>

                <p v-if="detailTarget?.kind === 'desktop'" class="tools-hint">
                  {{ t('extensions.mcp.desktopBuiltinHint') }}
                </p>

                <div v-if="(detailTarget?.kind === 'installed' || detailTarget?.kind === 'claude') && detailProbe?.status === 'probing'" class="tools-state">
                  <Loader2 :size="14" class="spin" />
                  <span>{{ t('extensions.mcp.loadingTools') }}</span>
                </div>
                <div v-else-if="(detailTarget?.kind === 'installed' || detailTarget?.kind === 'claude') && detailProbe?.status === 'failed'" class="tools-state error">
                  <span>{{ t('extensions.mcp.toolsFailed', { error: detailProbe.error || t('extensions.mcp.connectionFailed') }) }}</span>
                </div>
                <div v-else-if="!detailTools.length" class="tools-state">
                  <span>{{ t('extensions.mcp.noTools') }}</span>
                </div>
                <ul v-else class="tool-list">
                  <li v-for="tool in detailTools" :key="tool.name" class="tool-item">
                    <code class="tool-name">{{ tool.name }}</code>
                    <p v-if="tool.description" class="tool-desc">{{ tool.description }}</p>
                  </li>
                </ul>
              </section>
            </div>

            <footer v-if="detailInstalledItem" class="detail-footer">
              <button class="ghost-btn" @click="editDetail">
                <Pencil :size="14" />
                {{ t('extensions.mcp.edit') }}
              </button>
              <button class="ghost-btn" @click="toggleDetail">
                <Power :size="14" />
                {{ detailInstalledItem.enabled ? t('extensions.mcp.disableAction') : t('extensions.mcp.enableAction') }}
              </button>
            </footer>
            <footer v-else-if="detailClaudeItem" class="detail-footer">
              <span class="detail-footer-hint">{{ t('extensions.mcp.claudeToggleHint') }}</span>
              <button class="ghost-btn" @click="toggleDetailClaude">
                <Power :size="14" />
                {{ detailClaudeItem.enabled ? t('extensions.mcp.disableAction') : t('extensions.mcp.enableAction') }}
              </button>
            </footer>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Search,
  Plus,
  Loader2,
  Plug,
  BadgeCheck,
  X,
  RefreshCw,
  Pencil,
  Power,
  Wrench,
} from 'lucide-vue-next'
import { useMcpStore, type MCPServer, type McpToolInfo } from '@/stores/mcp'
import { useDialog } from '@/composables/useDialog'
import { useAppStore } from '@/stores/app'
import { useSettingsStore } from '@/stores/settings'
import { BUILTIN_MCP_PRESETS } from '@/lib/builtinMcp'
import { DESKTOP_BUILTIN_MCP_SERVERS } from '@/shared/desktopMcpServers'
import type { ClaudeMcpServerInfo, PiForeignServerInfo } from '@/types/electron'
import McpServerEditor from '@/components/mcp/McpServerEditor.vue'

interface InstalledItem {
  name: string
  server: MCPServer
  summary: string
  transport: string
  enabled: boolean
  isPreset: boolean
}

interface DesktopBuiltinItem {
  name: string
  id: 'browser' | 'imagegen' | 'todo'
  description: string
  tools: McpToolInfo[]
}

const { t } = useI18n()
const mcpStore = useMcpStore()
const appStore = useAppStore()
const settingsStore = useSettingsStore()
const { showAlert } = useDialog()

const isPiEngine = computed(() => settingsStore.engineType === 'pi')

const search = ref('')
const editorOpen = ref(false)
const editingName = ref<string | undefined>()
const editingServer = ref<MCPServer | undefined>()
const detailTarget = ref<{ kind: 'installed' | 'desktop' | 'claude'; name: string } | null>(null)

const query = computed(() => search.value.trim().toLowerCase())

function matchesQuery(...fields: Array<string | undefined>): boolean {
  if (!query.value) return true
  return fields.some(field => (field || '').toLowerCase().includes(query.value))
}

function serverSummary(server: MCPServer): string {
  if (server.type === 'http' || server.type === 'sse') return server.url || ''
  return [server.command, ...(server.args || [])].filter(Boolean).join(' ')
}

function serverTransport(server: MCPServer): string {
  return server.type || 'stdio'
}

function claudeSummary(item: ClaudeMcpServerInfo): string {
  const config = item.config
  if (config.type === 'http' || config.type === 'sse' || (!config.command && config.url)) return config.url || ''
  return [config.command, ...(config.args || [])].filter(Boolean).join(' ')
}

function toInstalledItem(server: MCPServer): InstalledItem {
  return {
    name: server.name,
    server,
    summary: serverSummary(server),
    transport: serverTransport(server),
    enabled: server.enabled !== false,
    isPreset: server._source === 'builtin',
  }
}

function isInstalledServer(server: MCPServer): boolean {
  if (server._source === 'builtin') return server.enabled !== false
  return true
}

const installedItems = computed(() =>
  mcpStore.serverList
    .filter(isInstalledServer)
    .map(toInstalledItem)
    .filter(item => matchesQuery(item.name, item.summary, item.transport)),
)

const claudeServers = computed(() =>
  (mcpStore.claudeState?.servers ?? [])
    .filter(item => matchesQuery(item.name, claudeSummary(item), item.scope)),
)

const piForeignServers = computed<PiForeignServerInfo[]>(() =>
  (mcpStore.piState?.foreign ?? [])
    .filter(item => matchesQuery(item.name, item.target, item.transport)),
)

const piSkippedItems = computed(() =>
  (mcpStore.piState?.skipped ?? [])
    .filter(item => mcpStore.servers[item.key]?.enabled !== false)
    .filter(item => matchesQuery(item.key)),
)

const desktopBuiltinItems = computed<DesktopBuiltinItem[]>(() =>
  DESKTOP_BUILTIN_MCP_SERVERS
    .map(server => ({
      name: server.name,
      id: server.id,
      description: t(`extensions.mcp.desktopBuiltin.${server.id}.description`),
      tools: server.tools,
    }))
    .filter(item => matchesQuery(item.name, item.description)),
)

const presetItems = computed(() =>
  BUILTIN_MCP_PRESETS
    .map(preset => {
      const server = mcpStore.servers[preset.key]
      const enabled = server ? server.enabled !== false : false
      return {
        key: preset.key,
        name: preset.name,
        description: preset.description,
        enabled,
      }
    })
    .filter(item => !item.enabled)
    .filter(item => matchesQuery(item.name, item.description)),
)

const detailInstalledItem = computed<InstalledItem | null>(() => {
  if (detailTarget.value?.kind !== 'installed') return null
  const server = mcpStore.servers[detailTarget.value.name]
  return server ? toInstalledItem(server) : null
})

const detailDesktopItem = computed<DesktopBuiltinItem | null>(() => {
  if (detailTarget.value?.kind !== 'desktop') return null
  return desktopBuiltinItems.value.find(item => item.name === detailTarget.value?.name) ?? null
})

const detailClaudeItem = computed<ClaudeMcpServerInfo | null>(() => {
  if (detailTarget.value?.kind !== 'claude') return null
  return mcpStore.claudeState?.servers.find(item => item.name === detailTarget.value?.name) ?? null
})

const detailProbe = computed(() => {
  if (detailTarget.value?.kind !== 'installed' && detailTarget.value?.kind !== 'claude') return undefined
  return mcpStore.getProbeResult(detailTarget.value.name)
})

const detailName = computed(() =>
  detailInstalledItem.value?.name ?? detailClaudeItem.value?.name ?? detailDesktopItem.value?.name ?? '',
)
const detailDescription = computed(() =>
  detailInstalledItem.value?.summary
    || (detailClaudeItem.value ? claudeSummary(detailClaudeItem.value) : '')
    || detailDesktopItem.value?.description
    || '',
)
const detailTransport = computed(() =>
  detailInstalledItem.value?.transport || detailClaudeItem.value?.config.type || (detailClaudeItem.value ? 'stdio' : ''),
)
const detailCommand = computed(() => {
  if (detailClaudeItem.value) return claudeSummary(detailClaudeItem.value)
  const server = detailInstalledItem.value?.server
  if (!server) return ''
  if (server.type === 'http' || server.type === 'sse') return server.url || ''
  return serverSummary(server)
})
const detailSourceLabel = computed(() => {
  if (detailTarget.value?.kind === 'desktop') return t('extensions.mcp.builtin')
  if (detailClaudeItem.value) {
    return t(`extensions.mcp.claudeScope.${detailClaudeItem.value.scope}`)
  }
  const item = detailInstalledItem.value
  if (!item) return ''
  if (item.isPreset) return t('extensions.mcp.presetTag')
  return t('extensions.mcp.custom')
})
const detailStatus = computed<'connected' | 'failed' | 'probing' | 'idle'>(() => {
  if (detailTarget.value?.kind === 'desktop') return 'connected'
  const probe = detailProbe.value
  if (probe?.status === 'probing') return 'probing'
  if (probe?.status === 'connected') return 'connected'
  if (probe?.status === 'failed') return 'failed'
  const name = detailInstalledItem.value?.name ?? detailClaudeItem.value?.name
  const runtime = name ? mcpStore.getRuntimeStatusForServer(name) : undefined
  if (runtime?.status === 'connected') return 'connected'
  if (runtime?.status === 'failed') return 'failed'
  return 'idle'
})
const detailTools = computed<McpToolInfo[]>(() => {
  if (detailTarget.value?.kind === 'desktop') return detailDesktopItem.value?.tools ?? []
  if (detailProbe.value?.status === 'connected' && detailProbe.value.tools?.length) {
    return detailProbe.value.tools
  }
  const name = detailInstalledItem.value?.name ?? detailClaudeItem.value?.name
  if (name) {
    const runtime = mcpStore.getRuntimeStatusForServer(name)
    if (runtime?.tools?.length) return runtime.tools
  }
  return []
})

function openDetail(name: string) {
  detailTarget.value = { kind: 'installed', name }
  const existing = mcpStore.getProbeResult(name)
  if (!existing || existing.status === 'failed') {
    void mcpStore.probeServer(name)
  }
}

function openClaudeDetail(name: string) {
  detailTarget.value = { kind: 'claude', name }
  const existing = mcpStore.getProbeResult(name)
  if (!existing || existing.status === 'failed') {
    void mcpStore.probeServer(name)
  }
}

function openDesktopBuiltin(name: string) {
  detailTarget.value = { kind: 'desktop', name }
}

function closeDetail() {
  detailTarget.value = null
}

async function refreshProbe() {
  if (detailTarget.value?.kind !== 'installed' && detailTarget.value?.kind !== 'claude') return
  await mcpStore.probeServer(detailTarget.value.name)
}

async function toggleDetail() {
  const item = detailInstalledItem.value
  if (!item) return
  await toggleInstalled(item)
}

async function toggleDetailClaude() {
  const item = detailClaudeItem.value
  if (!item) return
  await toggleClaude(item)
}

async function editDetail() {
  const item = detailInstalledItem.value
  if (!item) return
  closeDetail()
  handleEdit(item.name, item.server)
}

async function toggleBuiltin(key: string, enabled: boolean) {
  try {
    await mcpStore.toggleServerEnabled(key, enabled)
  } catch (err) {
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

async function toggleInstalled(item: InstalledItem) {
  try {
    await mcpStore.toggleServerEnabled(item.name, !item.enabled)
  } catch (err) {
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

async function toggleClaude(item: ClaudeMcpServerInfo) {
  try {
    const result = await mcpStore.toggleClaudeServer(item.name, !item.enabled)
    if (!result.ok) {
      await mcpStore.fetchClaudeState(appStore.projectRoot)
      await showAlert(t(`extensions.mcp.claudeToggleFailed.${result.reason ?? 'write-failed'}`))
    }
  } catch (err) {
    await mcpStore.fetchClaudeState(appStore.projectRoot)
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

async function togglePiForeign(name: string, enabled: boolean) {
  try {
    const result = await mcpStore.togglePiForeignServer(name, enabled)
    if (!result.ok) {
      await mcpStore.fetchPiState()
      await showAlert(t(`mcpSettings.piToggleFailed.${result.reason ?? 'write-failed'}`))
    }
  } catch (err) {
    await mcpStore.fetchPiState()
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

function handleAdd() {
  editingName.value = undefined
  editingServer.value = undefined
  editorOpen.value = true
}

function handleEdit(name: string, server: MCPServer) {
  editingName.value = name
  editingServer.value = server
  editorOpen.value = true
}

function handleEditBuiltin(key: string) {
  const server = mcpStore.servers[key]
  if (server) handleEdit(key, server)
}

async function handleSave(name: string, server: Omit<MCPServer, 'id' | 'name'>) {
  try {
    if (editingName.value && editingName.value !== name) {
      await mcpStore.updateServer(name, server, editingName.value)
    } else if (editingName.value) {
      await mcpStore.updateServer(name, server)
    } else {
      await mcpStore.addServer(name, server)
    }
    editorOpen.value = false
  } catch (err) {
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

function loadEngineNativeState() {
  if (isPiEngine.value) {
    void mcpStore.fetchPiState()
  } else {
    void mcpStore.fetchClaudeState(appStore.projectRoot)
  }
}

onMounted(() => {
  void mcpStore.fetchServers()
  loadEngineNativeState()
})

watch(() => settingsStore.engineType, () => loadEngineNativeState())
watch(() => appStore.projectRoot, () => {
  if (!isPiEngine.value) void mcpStore.fetchClaudeState(appStore.projectRoot)
})
</script>

<style scoped lang="scss">
@use './extensions-shared' as *;

.section-empty {
  margin: 0;
  padding: 14px;
  border: 1px dashed var(--border-default);
  border-radius: var(--radius-lg);
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.local-tag {
  padding: 1px 6px;
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  flex-shrink: 0;
}

.section-hint {
  margin: 0 0 10px;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.card-warn {
  margin: 5px 0 0;
  font-size: var(--text-xs);
  color: var(--error);
}

.warn-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.warn-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 8px 12px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.warn-name {
  font-weight: 600;
  color: var(--text-primary);
  flex-shrink: 0;
}

.warn-reason {
  color: var(--text-muted);
}

.detail-footer-hint {
  font-size: var(--text-xs);
  color: var(--text-muted);
  margin-right: auto;
}

.mcp-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.mcp-toggle-state {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  white-space: nowrap;

  &.off {
    color: var(--text-muted);
  }
}

.detail-meta {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 16px;
}

.meta-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.meta-label {
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.meta-value {
  font-size: var(--text-sm);
  color: var(--text-primary);
}

.meta-code {
  padding: 6px 8px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-family: var(--font-mono, monospace);
  font-size: var(--text-xs);
  word-break: break-all;
}

.tools-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.tools-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.tools-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.tools-hint {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.tools-state {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 0;
  font-size: var(--text-sm);
  color: var(--text-muted);

  &.error {
    color: var(--error);
  }
}

.tool-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.tool-item {
  padding: 10px 12px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background: var(--bg-primary);
}

.tool-name {
  display: inline-block;
  font-family: var(--font-mono, monospace);
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
  word-break: break-all;
}

.tool-desc {
  margin: 5px 0 0;
  font-size: var(--text-sm);
  line-height: 1.45;
  color: var(--text-muted);
}

.ghost-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-primary);
  font-size: var(--text-sm);
  cursor: pointer;

  &:hover:not(:disabled) {
    border-color: var(--accent-primary);
    color: var(--accent-primary);
  }

  &:disabled {
    opacity: 0.6;
    cursor: default;
  }
}
</style>
