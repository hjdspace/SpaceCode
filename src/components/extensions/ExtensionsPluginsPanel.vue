<template>
  <div class="ext-panel">
    <header class="panel-header">
      <div>
        <h2 class="panel-title">{{ t('extensions.plugins.title') }}</h2>
        <p class="panel-desc">{{ t('extensions.plugins.description') }}</p>
      </div>
      <div class="segmented">
        <button
          class="segmented-btn"
          :class="{ active: activeTab === 'installed' }"
          @click="activeTab = 'installed'"
        >
          {{ t('extensions.plugins.tabs.installed') }}
          <span class="tab-count">{{ installedPlugins.length }}</span>
        </button>
        <button
          class="segmented-btn"
          :class="{ active: activeTab === 'available' }"
          @click="activeTab = 'available'"
        >
          {{ t('extensions.plugins.tabs.available') }}
          <span class="tab-count">{{ availablePlugins.length }}</span>
        </button>
      </div>
    </header>

    <div class="toolbar">
      <div class="search-box">
        <Search :size="14" />
        <input
          v-model="search"
          type="text"
          :placeholder="activeTab === 'installed' ? t('extensions.plugins.searchInstalled') : t('extensions.plugins.searchAvailable')"
        />
      </div>
      <button class="secondary-btn" :disabled="loading" @click="loadPlugins">
        <RefreshCw :size="14" :class="{ spin: loading }" />
      </button>
      <button class="primary-btn" @click="openMarketplaceDialog">
        <Plus :size="14" />
        {{ t('extensions.plugins.addMarketplace') }}
      </button>
    </div>

    <div class="panel-scroll">
      <div v-if="loadError" class="warning-banner">
        <AlertTriangle :size="14" />
        <span>{{ loadError }}</span>
      </div>
      <div v-if="!cliAvailable && !loading" class="warning-banner">
        <AlertTriangle :size="14" />
        <span>{{ t('extensions.plugins.cliUnavailable') }}</span>
      </div>

      <div v-if="loading && installedPlugins.length === 0" class="state-row">
        <Loader2 :size="16" class="spin" />
        <span>{{ t('extensions.common.loading') }}</span>
      </div>

      <template v-else>
        <!-- Installed -->
        <template v-if="activeTab === 'installed'">
          <section v-if="filteredInstalled.length" class="card-section">
            <div class="section-title">
              <span>{{ t('extensions.plugins.tabs.installed') }}</span>
              <span class="section-count">{{ filteredInstalled.length }}</span>
            </div>
            <div class="card-grid">
              <div
                v-for="plugin in filteredInstalled"
                :key="plugin.id"
                class="ext-card plugin-card"
                :class="{ disabled: !plugin.enabled }"
                @click="openDetail('installed', plugin.id)"
              >
                <div class="card-icon plugin-icon">
                  <Package :size="18" />
                </div>
                <div class="card-body">
                  <div class="card-title-row">
                    <span class="card-name">{{ plugin.name }}</span>
                    <span v-if="plugin.version" class="version-tag">v{{ plugin.version }}</span>
                    <span class="scope-tag">{{ scopeLabel(plugin.scope) }}</span>
                  </div>
                  <p class="card-desc">{{ plugin.description || plugin.id }}</p>
                  <div class="plugin-meta">
                    <span class="meta-pill">{{ plugin.marketplaceName }}</span>
                    <span v-if="plugin.componentSummary" class="meta-text">{{ plugin.componentSummary }}</span>
                  </div>
                </div>
                <div class="plugin-actions" @click.stop>
                  <label class="switch" :title="plugin.enabled ? t('extensions.plugins.disable') : t('extensions.plugins.enable')">
                    <input
                      type="checkbox"
                      :checked="plugin.enabled"
                      :disabled="busyId === plugin.id"
                      @change="togglePlugin(plugin, $event)"
                    />
                    <span class="switch-track" />
                  </label>
                  <button
                    class="icon-danger-btn"
                    :title="t('extensions.plugins.uninstall')"
                    :disabled="busyId === plugin.id"
                    @click="uninstallPlugin(plugin)"
                  >
                    <Loader2 v-if="busyId === plugin.id" :size="14" class="spin" />
                    <Trash2 v-else :size="14" />
                  </button>
                </div>
              </div>
            </div>
          </section>
          <div v-else class="empty-state">
            <Package :size="32" />
            <p>{{ t('extensions.plugins.emptyInstalled') }}</p>
          </div>
        </template>

        <!-- Available -->
        <template v-else>
          <section v-if="marketplaces.length" class="card-section">
            <div class="section-title">
              <span>{{ t('extensions.plugins.marketplaces') }}</span>
              <span class="section-count">{{ marketplaces.length }}</span>
            </div>
            <div class="marketplace-list">
              <span v-for="m in marketplaces" :key="m.name" class="marketplace-chip" :title="m.source || m.name">
                {{ m.name }}
              </span>
            </div>
          </section>

          <section v-if="filteredAvailable.length" class="card-section">
            <div class="section-title">
              <span>{{ t('extensions.plugins.tabs.available') }}</span>
              <span class="section-count">{{ filteredAvailable.length }}</span>
            </div>
            <div class="card-grid">
              <div
                v-for="plugin in filteredAvailable"
                :key="plugin.pluginId"
                class="ext-card plugin-card"
                @click="openDetail('available', plugin.pluginId)"
              >
                <div class="card-icon plugin-icon">
                  <Package :size="18" />
                </div>
                <div class="card-body">
                  <div class="card-title-row">
                    <span class="card-name">{{ plugin.name }}</span>
                    <span v-if="plugin.category" class="meta-pill">{{ plugin.category }}</span>
                  </div>
                  <p class="card-desc">{{ plugin.description }}</p>
                  <div class="plugin-meta">
                    <span v-if="plugin.author" class="meta-text">{{ t('extensions.common.author', { name: plugin.author }) }}</span>
                    <span v-if="plugin.installCount" class="meta-text">{{ t('extensions.plugins.installCount', { count: formatCount(plugin.installCount) }) }}</span>
                    <span v-if="plugin.componentSummary" class="meta-text">{{ plugin.componentSummary }}</span>
                  </div>
                </div>
                <button
                  class="card-add-btn"
                  :disabled="busyId === plugin.pluginId"
                  @click.stop="openInstallDialog(plugin)"
                >
                  <Loader2 v-if="busyId === plugin.pluginId" :size="12" class="spin" />
                  <Plus v-else :size="12" />
                  {{ t('extensions.plugins.install') }}
                </button>
              </div>
            </div>
          </section>
          <div v-else class="empty-state">
            <Package :size="32" />
            <p>{{ t('extensions.plugins.emptyAvailable') }}</p>
          </div>
        </template>
      </template>
    </div>

    <!-- Plugin detail modal -->
    <Teleport to="body">
      <Transition name="dialog">
        <div v-if="selectedDetail" class="detail-overlay" @click.self="closeDetail">
          <div class="detail-modal">
            <header class="detail-header">
              <div class="detail-icon plugin-icon">
                <Package :size="20" />
              </div>
              <div class="detail-heading">
                <div class="detail-name-row">
                  <h3>{{ selectedDetail.name }}</h3>
                  <span class="detail-type">{{ t('extensions.nav.plugins') }}</span>
                  <span v-if="selectedDetail.version" class="version-tag">v{{ selectedDetail.version }}</span>
                </div>
                <p class="detail-desc">{{ selectedDetail.description || selectedDetail.pluginId }}</p>
              </div>
              <div class="detail-header-actions">
                <label
                  v-if="selectedDetail.kind === 'installed'"
                  class="switch"
                  :class="{ disabled: busyId === selectedDetail.id }"
                  :title="selectedDetail.enabled ? t('extensions.plugins.disable') : t('extensions.plugins.enable')"
                >
                  <input
                    type="checkbox"
                    :checked="selectedDetail.enabled"
                    :disabled="busyId === selectedDetail.id"
                    @change="toggleDetailPlugin"
                  />
                  <span class="switch-track" />
                </label>
                <button class="icon-btn" :title="t('extensions.common.close')" @click="closeDetail">
                  <X :size="16" />
                </button>
              </div>
            </header>

            <div class="detail-body">
              <div class="detail-meta">
                <div class="meta-item">
                  <span class="meta-label">{{ t('extensions.plugins.info.marketplace') }}</span>
                  <span class="meta-value">{{ selectedDetail.marketplaceName }}</span>
                </div>
                <div v-if="selectedDetail.author" class="meta-item">
                  <span class="meta-label">{{ t('extensions.plugins.info.author') }}</span>
                  <span class="meta-value">{{ selectedDetail.author }}</span>
                </div>
                <div v-if="selectedDetail.category" class="meta-item">
                  <span class="meta-label">{{ t('extensions.plugins.info.category') }}</span>
                  <span class="meta-value">{{ selectedDetail.category }}</span>
                </div>
                <div v-if="selectedDetail.kind === 'available' && selectedDetail.installCount" class="meta-item">
                  <span class="meta-label">{{ t('extensions.plugins.info.installCount') }}</span>
                  <span class="meta-value">{{ t('extensions.plugins.installCount', { count: formatCount(selectedDetail.installCount) }) }}</span>
                </div>
                <div v-if="selectedDetail.scope" class="meta-item">
                  <span class="meta-label">{{ t('extensions.plugins.info.scope') }}</span>
                  <span class="meta-value">{{ scopeLabel(selectedDetail.scope) }}</span>
                </div>
                <div v-if="selectedDetail.kind === 'installed'" class="meta-item">
                  <span class="meta-label">{{ t('extensions.plugins.info.status') }}</span>
                  <span class="meta-value">
                    {{ selectedDetail.enabled ? t('extensions.plugins.enabled') : t('extensions.plugins.disabled') }}
                  </span>
                </div>
                <div v-if="selectedDetail.homepage" class="meta-item">
                  <span class="meta-label">{{ t('extensions.plugins.info.homepage') }}</span>
                  <a
                    class="meta-value meta-link"
                    :href="selectedDetail.homepage"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {{ selectedDetail.homepage }}
                  </a>
                </div>
              </div>

              <section class="components-section">
                <div class="components-title">{{ t('extensions.plugins.components') }}</div>
                <template v-if="detailComponentGroups.length">
                  <div v-for="group in detailComponentGroups" :key="group.type" class="component-group">
                    <div class="component-group-title">
                      <span>{{ t(`extensions.plugins.componentTypes.${group.type}`) }}</span>
                      <span class="section-count">{{ group.names.length }}</span>
                    </div>
                    <div class="component-chips">
                      <span v-for="name in group.names" :key="name" class="component-chip">{{ name }}</span>
                    </div>
                  </div>
                </template>
                <p v-else class="detail-empty">{{ t('extensions.plugins.noComponents') }}</p>
              </section>
            </div>

            <footer class="detail-footer">
              <template v-if="selectedDetail.kind === 'installed'">
                <button
                  class="danger-ghost-btn"
                  :disabled="busyId === selectedDetail.id"
                  @click="uninstallSelectedDetail"
                >
                  <Loader2 v-if="busyId === selectedDetail.id" :size="14" class="spin" />
                  <Trash2 v-else :size="14" />
                  {{ t('extensions.plugins.uninstall') }}
                </button>
                <span class="status-badge" :class="{ off: !selectedDetail.enabled }">
                  {{ selectedDetail.enabled ? t('extensions.plugins.enabled') : t('extensions.plugins.disabled') }}
                </span>
              </template>
              <template v-else>
                <div class="scope-toggle">
                  <button
                    class="scope-option"
                    :class="{ active: detailInstallScope === 'user' }"
                    @click="detailInstallScope = 'user'"
                  >
                    {{ t('extensions.plugins.scopeUser') }}
                  </button>
                  <button
                    class="scope-option"
                    :class="{ active: detailInstallScope === 'project' }"
                    @click="detailInstallScope = 'project'"
                  >
                    {{ t('extensions.plugins.scopeProject') }}
                  </button>
                </div>
                <button
                  class="primary-btn"
                  :disabled="busyId === selectedDetail.id"
                  @click="installSelectedDetail"
                >
                  <Loader2 v-if="busyId === selectedDetail.id" :size="14" class="spin" />
                  {{ t('extensions.plugins.install') }}
                </button>
              </template>
            </footer>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- Install scope dialog -->
    <Teleport to="body">
      <Transition name="dialog">
        <div v-if="installTarget" class="detail-overlay" @click.self="installTarget = null">
          <div class="mini-modal">
            <h3>{{ t('extensions.plugins.install') }} · {{ installTarget.name }}</h3>
            <p class="mini-desc">{{ installTarget.description }}</p>
            <div class="scope-picker">
              <button
                class="scope-choice"
                :class="{ active: installScope === 'user' }"
                @click="installScope = 'user'"
              >
                {{ t('extensions.plugins.scopeUser') }}
              </button>
              <button
                class="scope-choice"
                :class="{ active: installScope === 'project' }"
                @click="installScope = 'project'"
              >
                {{ t('extensions.plugins.scopeProject') }}
              </button>
            </div>
            <div class="mini-footer">
              <button class="ghost-btn" @click="installTarget = null">{{ t('extensions.common.cancel') }}</button>
              <button class="primary-btn" @click="confirmInstall">{{ t('extensions.plugins.install') }}</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- Add marketplace dialog -->
    <Teleport to="body">
      <Transition name="dialog">
        <div v-if="marketplaceDialogOpen" class="detail-overlay" @click.self="marketplaceDialogOpen = false">
          <div class="mini-modal">
            <h3>{{ t('extensions.plugins.addMarketplaceTitle') }}</h3>
            <label class="field-label" for="ext-mp-source">{{ t('extensions.plugins.sourceLabel') }}</label>
            <input
              id="ext-mp-source"
              v-model="marketplaceSource"
              class="text-input"
              type="text"
              :placeholder="t('extensions.plugins.marketplacePlaceholder')"
              @keyup.enter="confirmAddMarketplace"
            />
            <div class="mini-footer">
              <button class="ghost-btn" @click="marketplaceDialogOpen = false">{{ t('extensions.common.cancel') }}</button>
              <button class="primary-btn" :disabled="!marketplaceSource.trim() || busyId === '__marketplace__'" @click="confirmAddMarketplace">
                <Loader2 v-if="busyId === '__marketplace__'" :size="12" class="spin" />
                {{ t('extensions.plugins.addMarketplace') }}
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { Search, Plus, Loader2, Package, Trash2, RefreshCw, AlertTriangle, X } from 'lucide-vue-next'
import { api } from '@/services/electronAPI'
import type {
  InstalledPlugin,
  AvailablePlugin,
  PluginScope,
  PluginComponent,
  PluginComponentCounts,
  PluginComponentType,
} from '@/services/api/plugins'
import { useAppStore } from '@/stores/app'
import { useDialog } from '@/composables/useDialog'

type DetailKind = 'installed' | 'available'

interface PluginDetailView {
  kind: DetailKind
  id: string
  pluginId: string
  name: string
  description: string
  marketplaceName: string
  author?: string
  category?: string
  homepage?: string
  installCount?: number
  version?: string
  scope?: string
  enabled?: boolean
  components: PluginComponent[]
}

const COMPONENT_TYPE_ORDER: PluginComponentType[] = ['skill', 'command', 'agent', 'hook', 'mcp', 'lsp', 'bin']

const { t } = useI18n()
const appStore = useAppStore()
const { showAlert, showConfirm } = useDialog()

const loading = ref(false)
const loadError = ref('')
const cliAvailable = ref(true)
const installed = ref<InstalledPlugin[]>([])
const available = ref<AvailablePlugin[]>([])
const marketplaces = ref<Array<{ name: string; source?: string }>>([])

const activeTab = ref<'installed' | 'available'>('installed')
const search = ref('')
const busyId = ref<string | null>(null)

const installTarget = ref<AvailablePlugin | null>(null)
const installScope = ref<PluginScope>('user')

const detailSelection = ref<{ kind: DetailKind; id: string } | null>(null)
const detailInstallScope = ref<PluginScope>('user')

const marketplaceDialogOpen = ref(false)
const marketplaceSource = ref('')

const cwd = () => appStore.projectRoot || undefined

const componentSummary = (counts: PluginComponentCounts): string => {
  const parts: string[] = []
  if (counts.skills) parts.push(t('extensions.plugins.componentSummary.skills', { count: counts.skills }))
  if (counts.commands) parts.push(t('extensions.plugins.componentSummary.commands', { count: counts.commands }))
  if (counts.agents) parts.push(t('extensions.plugins.componentSummary.agents', { count: counts.agents }))
  if (counts.hooks) parts.push(t('extensions.plugins.componentSummary.hooks', { count: counts.hooks }))
  if (counts.mcpServers) parts.push(t('extensions.plugins.componentSummary.mcp', { count: counts.mcpServers }))
  if (counts.lspServers) parts.push(t('extensions.plugins.componentSummary.lsp', { count: counts.lspServers }))
  if (counts.bin) parts.push(t('extensions.plugins.componentSummary.bin', { count: counts.bin }))
  return parts.join(' · ')
}

const installedPlugins = computed(() =>
  installed.value.map(plugin => ({
    ...plugin,
    componentSummary: componentSummary(plugin.componentCounts),
  })),
)

const availablePlugins = computed(() =>
  available.value.map(plugin => ({
    ...plugin,
    componentSummary: componentSummary(plugin.componentCounts),
  })),
)

const query = computed(() => search.value.trim().toLowerCase())

const filteredInstalled = computed(() =>
  installedPlugins.value.filter(p =>
    !query.value ||
    p.name.toLowerCase().includes(query.value) ||
    p.description.toLowerCase().includes(query.value) ||
    p.id.toLowerCase().includes(query.value),
  ),
)

const filteredAvailable = computed(() =>
  availablePlugins.value.filter(p =>
    !query.value ||
    p.name.toLowerCase().includes(query.value) ||
    p.description.toLowerCase().includes(query.value) ||
    p.pluginId.toLowerCase().includes(query.value),
  ),
)

const selectedDetail = computed<PluginDetailView | null>(() => {
  const selection = detailSelection.value
  if (!selection) return null
  if (selection.kind === 'installed') {
    const plugin = installedPlugins.value.find(p => p.id === selection.id)
    if (!plugin) return null
    return {
      kind: 'installed',
      id: plugin.id,
      pluginId: plugin.id,
      name: plugin.name,
      description: plugin.description,
      marketplaceName: plugin.marketplaceName,
      author: plugin.author,
      category: plugin.category,
      homepage: plugin.homepage,
      version: plugin.version || undefined,
      scope: plugin.scope,
      enabled: plugin.enabled,
      components: plugin.components || [],
    }
  }
  const plugin = availablePlugins.value.find(p => p.pluginId === selection.id)
  if (!plugin) return null
  return {
    kind: 'available',
    id: plugin.pluginId,
    pluginId: plugin.pluginId,
    name: plugin.name,
    description: plugin.description,
    marketplaceName: plugin.marketplaceName,
    author: plugin.author,
    category: plugin.category,
    homepage: plugin.homepage,
    installCount: plugin.installCount,
    components: plugin.components || [],
  }
})

const detailComponentGroups = computed(() => {
  const components = selectedDetail.value?.components || []
  return COMPONENT_TYPE_ORDER
    .map(type => ({
      type,
      names: components.filter(component => component.type === type).map(component => component.name),
    }))
    .filter(group => group.names.length > 0)
})

function formatCount(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`
  return String(count)
}

function scopeLabel(scope: string): string {
  if (scope === 'project') return t('extensions.plugins.scopeProjectTag')
  if (scope === 'local') return t('extensions.plugins.scopeProjectTag')
  return t('extensions.plugins.scopeUserTag')
}

function openDetail(kind: DetailKind, id: string) {
  detailInstallScope.value = 'user'
  detailSelection.value = { kind, id }
}

function closeDetail() {
  detailSelection.value = null
}

let pluginsFetched = false

async function loadPlugins() {
  loading.value = true
  loadError.value = ''
  try {
    const result = await api.plugins.list(cwd())
    cliAvailable.value = result.cliAvailable
    installed.value = result.installed || []
    available.value = result.available || []
    marketplaces.value = result.marketplaces || []
    loadError.value = result.error ? t('extensions.plugins.loadFailed', { error: result.error }) : ''
  } catch (err) {
    loadError.value = t('extensions.plugins.loadFailed', { error: err instanceof Error ? err.message : String(err) })
  } finally {
    loading.value = false
  }
}

function openInstallDialog(plugin: AvailablePlugin) {
  installTarget.value = plugin
  installScope.value = 'user'
}

async function installById(pluginId: string, scope: PluginScope): Promise<boolean> {
  busyId.value = pluginId
  try {
    const result = await api.plugins.install(pluginId, scope, cwd())
    if (!result.success) {
      await showAlert(t('extensions.plugins.installFailed', { error: result.error || '' }))
    }
    await loadPlugins()
    return result.success
  } finally {
    busyId.value = null
  }
}

async function confirmInstall() {
  const target = installTarget.value
  if (!target) return
  installTarget.value = null
  await installById(target.pluginId, installScope.value)
}

async function installSelectedDetail() {
  const view = selectedDetail.value
  if (!view || view.kind !== 'available') return
  const ok = await installById(view.pluginId, detailInstallScope.value)
  if (ok) closeDetail()
}

async function uninstallPlugin(plugin: InstalledPlugin): Promise<boolean> {
  if (!await showConfirm(t('extensions.common.uninstallConfirm', { name: plugin.name }), { variant: 'danger' })) return false
  busyId.value = plugin.id
  try {
    const result = await api.plugins.uninstall(plugin.id, (plugin.scope as PluginScope) || 'user', cwd())
    if (!result.success) {
      await showAlert(t('extensions.plugins.uninstallFailed', { error: result.error || '' }))
    }
    await loadPlugins()
    return result.success
  } finally {
    busyId.value = null
  }
}

async function uninstallSelectedDetail() {
  const view = selectedDetail.value
  if (!view || view.kind !== 'installed') return
  const plugin = installed.value.find(p => p.id === view.id)
  if (!plugin) return
  const removed = await uninstallPlugin(plugin)
  if (removed) closeDetail()
}

async function togglePlugin(plugin: InstalledPlugin, event?: Event): Promise<boolean> {
  busyId.value = plugin.id
  try {
    const action = plugin.enabled ? api.plugins.disable : api.plugins.enable
    const result = await action(plugin.id, (plugin.scope as PluginScope) || 'user', cwd())
    if (!result.success) {
      await showAlert(t('extensions.plugins.toggleFailed', { error: result.error || '' }))
      if (event) {
        const input = event.target as HTMLInputElement
        input.checked = plugin.enabled
      }
    }
    await loadPlugins()
    return result.success
  } finally {
    busyId.value = null
  }
}

async function toggleDetailPlugin(event: Event) {
  const view = selectedDetail.value
  if (!view || view.kind !== 'installed') return
  const plugin = installed.value.find(p => p.id === view.id)
  if (!plugin) {
    const input = event.target as HTMLInputElement
    input.checked = false
    return
  }
  await togglePlugin(plugin, event)
}

function openMarketplaceDialog() {
  marketplaceSource.value = ''
  marketplaceDialogOpen.value = true
}

async function confirmAddMarketplace() {
  const source = marketplaceSource.value.trim()
  if (!source) return
  busyId.value = '__marketplace__'
  try {
    const result = await api.plugins.addMarketplace(source)
    if (!result.success) {
      await showAlert(t('extensions.plugins.marketplaceFailed', { error: result.error || '' }))
      return
    }
    marketplaceDialogOpen.value = false
    await loadPlugins()
    activeTab.value = 'available'
  } finally {
    busyId.value = null
  }
}

onMounted(() => {
  if (pluginsFetched) return
  pluginsFetched = true
  void loadPlugins()
})
</script>

<style scoped lang="scss">
@use './extensions-shared' as *;

.plugin-icon {
  background: rgba(16, 185, 129, 0.14);
  color: #10b981;
}

.tab-count {
  margin-left: 4px;
  padding: 0 5px;
  border-radius: var(--radius-full);
  background: var(--bg-tertiary);
  color: var(--text-muted);
  font-size: var(--text-2xs);
}

.plugin-card {
  align-items: flex-start;

  &.disabled {
    opacity: 0.65;
  }
}

.plugin-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}

.meta-pill,
.version-tag {
  padding: 1px 6px;
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  flex-shrink: 0;
}

.meta-text {
  font-size: var(--text-2xs);
  color: var(--text-muted);
}

.plugin-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.icon-danger-btn {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: background 0.15s, color 0.15s;

  &:hover {
    background: var(--error-glow);
    color: var(--error);
  }

  &:disabled {
    opacity: 0.5;
    cursor: default;
  }
}

.secondary-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 8px 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;

  &:hover {
    border-color: var(--surface-border-strong);
    color: var(--text-primary);
  }

  &:disabled {
    opacity: 0.6;
    cursor: default;
  }
}

.warning-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
  padding: 9px 12px;
  border-radius: var(--radius-lg);
  background: rgba(245, 158, 11, 0.12);
  color: var(--warning, #f59e0b);
  font-size: var(--text-sm);
}

.marketplace-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.marketplace-chip {
  padding: 3px 9px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-full);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
}

.detail-meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 10px 16px;
  margin-bottom: 16px;
}

.meta-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.meta-label {
  font-size: var(--text-2xs);
  color: var(--text-muted);
}

.meta-value {
  font-size: var(--text-sm);
  color: var(--text-primary);
  word-break: break-word;
}

.meta-link {
  color: var(--accent-primary);
  text-decoration: none;

  &:hover {
    text-decoration: underline;
  }
}

.components-section {
  padding: 14px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background: var(--bg-primary);
}

.components-title {
  margin-bottom: 4px;
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-primary);
}

.component-group {
  margin-top: 12px;
}

.component-group-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-secondary);
}

.component-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.component-chip {
  padding: 2px 8px;
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.status-badge {
  padding: 3px 10px;
  border-radius: var(--radius-full);
  background: var(--success-glow);
  color: var(--success);
  font-size: var(--text-2xs);
  font-weight: 500;

  &.off {
    background: var(--bg-tertiary);
    color: var(--text-muted);
  }
}

.scope-toggle {
  display: inline-flex;
  padding: 3px;
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  border: 1px solid var(--border-default);
}

.scope-option {
  padding: 5px 12px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-sm);
  cursor: pointer;

  &.active {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
}

.mini-modal {
  width: min(440px, 100%);
  padding: 20px;
  border: 1px solid var(--surface-border-strong);
  border-radius: var(--radius-xl);
  background: var(--bg-primary);
  box-shadow: var(--shadow-xl);
  display: flex;
  flex-direction: column;
  gap: 12px;

  h3 {
    margin: 0;
    font-size: var(--text-lg);
    font-weight: 600;
    color: var(--text-primary);
  }
}

.mini-desc {
  margin: 0;
  font-size: var(--text-sm);
  line-height: 1.45;
  color: var(--text-muted);
}

.scope-picker {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.scope-choice {
  padding: 10px 12px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-md);
  text-align: left;
  cursor: pointer;

  &.active {
    border-color: var(--accent-primary);
    color: var(--text-primary);
  }
}

.field-label {
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.text-input {
  padding: 9px 12px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: var(--text-md);
  outline: none;

  &:focus {
    border-color: var(--accent-primary);
  }

  &::placeholder {
    color: var(--text-muted);
  }
}

.mini-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.ghost-btn {
  padding: 8px 14px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-md);
  cursor: pointer;

  &:hover {
    background: var(--bg-hover);
    color: var(--text-primary);
  }
}
</style>
