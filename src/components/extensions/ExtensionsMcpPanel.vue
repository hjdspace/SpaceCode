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
              <div class="card-icon mcp-icon">
                <Plug :size="18" />
              </div>
              <div class="card-body">
                <div class="card-title-row">
                  <span class="card-name">{{ item.name }}</span>
                  <span v-if="item.isPreset" class="local-tag">{{ t('extensions.mcp.presetTag') }}</span>
                  <span v-else-if="item.readonly" class="local-tag">{{ t('extensions.mcp.userConfigTag') }}</span>
                  <span v-if="!item.enabled" class="badge muted">{{ t('extensions.mcp.disabled') }}</span>
                </div>
                <p class="card-desc">{{ item.summary || t('extensions.mcp.noCommandOrUrl') }}</p>
              </div>
              <span v-if="item.readonly" class="local-tag readonly-tag">{{ t('extensions.mcp.readonly') }}</span>
              <button
                v-else
                class="card-add-btn"
                :class="{ added: item.enabled }"
                :disabled="mcpStore.loading"
                @click.stop="toggleInstalled(item)"
              >
                <Loader2
                  v-if="item.isPreset && mcpStore.localizingPresets[item.name]"
                  :size="12"
                  class="spin"
                />
                <Check v-else-if="item.enabled" :size="12" />
                <Plus v-else :size="12" />
                {{ item.enabled ? t('extensions.mcp.installedBadge') : t('extensions.mcp.install') }}
              </button>
            </div>
          </div>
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
              <div class="card-icon mcp-icon">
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
              <div class="card-icon mcp-icon">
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
              <div class="detail-icon mcp-icon">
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
                    v-if="detailTarget?.kind === 'installed'"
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

                <div v-if="detailTarget?.kind === 'installed' && detailProbe?.status === 'probing'" class="tools-state">
                  <Loader2 :size="14" class="spin" />
                  <span>{{ t('extensions.mcp.loadingTools') }}</span>
                </div>
                <div v-else-if="detailTarget?.kind === 'installed' && detailProbe?.status === 'failed'" class="tools-state error">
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

            <footer v-if="detailInstalledItem && detailInstalledItem.editable" class="detail-footer">
              <button class="ghost-btn" @click="editDetail">
                <Pencil :size="14" />
                {{ t('extensions.mcp.edit') }}
              </button>
              <button class="card-add-btn" @click="toggleDetail">
                <Check v-if="detailInstalledItem.enabled" :size="12" />
                <Plus v-else :size="12" />
                {{ detailInstalledItem.enabled ? t('extensions.mcp.installedBadge') : t('extensions.mcp.install') }}
              </button>
            </footer>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Search,
  Plus,
  Loader2,
  Plug,
  BadgeCheck,
  Check,
  X,
  RefreshCw,
  Pencil,
  Wrench,
} from 'lucide-vue-next'
import { useMcpStore, type MCPServer, type McpToolInfo } from '@/stores/mcp'
import { useDialog } from '@/composables/useDialog'
import { BUILTIN_MCP_PRESETS } from '@/lib/builtinMcp'
import { DESKTOP_BUILTIN_MCP_SERVERS } from '@/shared/desktopMcpServers'
import McpServerEditor from '@/components/mcp/McpServerEditor.vue'

interface InstalledItem {
  name: string
  server: MCPServer
  summary: string
  transport: string
  enabled: boolean
  editable: boolean
  readonly: boolean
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
const { showAlert } = useDialog()

const search = ref('')
const editorOpen = ref(false)
const editingName = ref<string | undefined>()
const editingServer = ref<MCPServer | undefined>()
const detailTarget = ref<{ kind: 'installed' | 'desktop'; name: string } | null>(null)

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

function toInstalledItem(server: MCPServer): InstalledItem {
  const readonly = server._source === 'claude.json'
  return {
    name: server.name,
    server,
    summary: serverSummary(server),
    transport: serverTransport(server),
    enabled: server.enabled !== false,
    editable: !readonly,
    readonly,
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

const detailProbe = computed(() => {
  if (detailTarget.value?.kind !== 'installed') return undefined
  return mcpStore.getProbeResult(detailTarget.value.name)
})

const detailName = computed(() => detailInstalledItem.value?.name ?? detailDesktopItem.value?.name ?? '')
const detailDescription = computed(() =>
  detailInstalledItem.value?.summary || detailDesktopItem.value?.description || '',
)
const detailTransport = computed(() => detailInstalledItem.value?.transport || '')
const detailCommand = computed(() => {
  const server = detailInstalledItem.value?.server
  if (!server) return ''
  if (server.type === 'http' || server.type === 'sse') return server.url || ''
  return serverSummary(server)
})
const detailSourceLabel = computed(() => {
  if (detailTarget.value?.kind === 'desktop') return t('extensions.mcp.builtin')
  const item = detailInstalledItem.value
  if (!item) return ''
  if (item.readonly) return t('extensions.mcp.userConfigTag')
  if (item.isPreset) return t('extensions.mcp.presetTag')
  return t('extensions.mcp.custom')
})
const detailStatus = computed<'connected' | 'failed' | 'probing' | 'idle'>(() => {
  if (detailTarget.value?.kind === 'desktop') return 'connected'
  const probe = detailProbe.value
  if (probe?.status === 'probing') return 'probing'
  if (probe?.status === 'connected') return 'connected'
  if (probe?.status === 'failed') return 'failed'
  const runtime = detailInstalledItem.value
    ? mcpStore.getRuntimeStatusForServer(detailInstalledItem.value.name)
    : undefined
  if (runtime?.status === 'connected') return 'connected'
  if (runtime?.status === 'failed') return 'failed'
  return 'idle'
})
const detailTools = computed<McpToolInfo[]>(() => {
  if (detailTarget.value?.kind === 'desktop') return detailDesktopItem.value?.tools ?? []
  if (detailProbe.value?.status === 'connected' && detailProbe.value.tools?.length) {
    return detailProbe.value.tools
  }
  if (detailInstalledItem.value) {
    const runtime = mcpStore.getRuntimeStatusForServer(detailInstalledItem.value.name)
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

function openDesktopBuiltin(name: string) {
  detailTarget.value = { kind: 'desktop', name }
}

function closeDetail() {
  detailTarget.value = null
}

async function refreshProbe() {
  if (detailTarget.value?.kind !== 'installed') return
  await mcpStore.probeServer(detailTarget.value.name)
}

async function toggleDetail() {
  const item = detailInstalledItem.value
  if (!item || !item.editable) return
  await toggleInstalled(item)
}

async function editDetail() {
  const item = detailInstalledItem.value
  if (!item || !item.editable) return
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
  if (!item.editable) return
  try {
    await mcpStore.toggleServerEnabled(item.name, !item.enabled)
  } catch (err) {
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

onMounted(() => {
  void mcpStore.fetchServers()
})
</script>

<style scoped lang="scss">
@use './extensions-shared' as *;

.mcp-icon {
  background: var(--info-glow);
  color: var(--info);
}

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

  &.readonly-tag {
    color: var(--text-muted);
  }
}

.card-add-btn.added {
  border-color: transparent;
  background: transparent;
  color: var(--success);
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
