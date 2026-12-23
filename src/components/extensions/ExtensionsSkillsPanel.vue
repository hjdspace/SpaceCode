<template>
  <div class="ext-panel">
    <header class="panel-header">
      <div>
        <h2 class="panel-title">{{ t('extensions.skills.title') }}</h2>
        <p class="panel-desc">{{ t('extensions.skills.description') }}</p>
      </div>
      <div class="segmented">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          class="segmented-btn"
          :class="{ active: activeTab === tab.id }"
          @click="activeTab = tab.id"
        >
          {{ t(tab.labelKey) }}
        </button>
      </div>
    </header>

    <div class="toolbar">
      <div class="search-box">
        <Search :size="14" />
        <input
          v-model="search"
          type="text"
          :placeholder="searchPlaceholder"
          @keyup.enter="handleSearchEnter"
        />
      </div>
      <button class="primary-btn" @click="showCreate = true">
        <Plus :size="14" />
        {{ t('extensions.skills.newSkill') }}
      </button>
    </div>

    <div class="panel-scroll">
      <div v-if="activeTab === 'market' && skillsStore.marketplaceFallback" class="warning-banner">
        <AlertTriangle :size="14" />
        <span>{{ t('extensions.skills.marketFallback') }}</span>
        <button class="banner-action" :disabled="skillsStore.marketplaceLoading" @click="runMarketSearch">
          <RefreshCw :size="12" :class="{ spin: skillsStore.marketplaceLoading }" />
          {{ t('extensions.common.retry') }}
        </button>
      </div>

      <div v-if="loadingActive && totalVisible === 0" class="state-row">
        <Loader2 :size="16" class="spin" />
        <span>{{ t('extensions.common.loading') }}</span>
      </div>

      <template v-else>
        <section v-for="group in groups" :key="group.key" class="card-section">
          <div v-if="group.label" class="section-title">
            <span>{{ group.label }}</span>
            <span class="section-count">{{ group.items.length }}</span>
          </div>
          <div v-if="group.items.length" class="card-grid">
            <div
              v-for="item in group.items"
              :key="item.id"
              class="ext-card"
              @click="openDetail(item)"
            >
              <div class="card-icon" :style="{ background: item.accent + '22', color: item.accent }">
                <component :is="item.kind === 'bundle' || item.kind === 'pack' ? Package : Zap" :size="18" />
              </div>
              <div class="card-body">
                <div class="card-title-row">
                  <span class="card-name">{{ item.name }}</span>
                  <span v-if="item.installed" class="badge installed">{{ t('extensions.common.installed') }}</span>
                  <span v-if="item.kind === 'installed' && item.enabled === false" class="badge muted">
                    {{ t('extensions.skills.disabledSkill') }}
                  </span>
                </div>
                <p class="card-desc">{{ item.description || item.category || '' }}</p>
              </div>
              <button
                v-if="!item.installed && item.kind !== 'installed'"
                class="card-add-btn"
                :disabled="!!installingId"
                @click.stop="requestInstall(item)"
              >
                <Loader2 v-if="installingId === item.id" :size="12" class="spin" />
                <Plus v-else :size="12" />
                {{ t('extensions.common.add') }}
              </button>
              <span v-else-if="item.scope" class="scope-tag">
                {{ item.scope === 'global' ? t('extensions.common.scopeGlobal') : t('extensions.common.scopeProject') }}
              </span>
            </div>
          </div>
        </section>

        <div v-if="totalVisible === 0" class="empty-state">
          <Zap :size="32" />
          <p>{{ t('extensions.skills.noResults') }}</p>
        </div>
      </template>
    </div>

    <!-- Detail modal (screenshot 3 style) -->
    <Teleport to="body">
      <Transition name="dialog">
        <div v-if="selected" class="detail-overlay" @click.self="closeDetail">
          <div class="detail-modal">
            <header class="detail-header">
              <div class="detail-icon" :style="{ background: selected.accent + '22', color: selected.accent }">
                <Zap :size="20" />
              </div>
              <div class="detail-heading">
                <div class="detail-name-row">
                  <h3>{{ selected.name }}</h3>
                  <span class="detail-type">{{ detailTypeLabel(selected) }}</span>
                </div>
                <p class="detail-desc">{{ selected.description }}</p>
              </div>
              <div class="detail-header-actions">
                <label
                  class="switch"
                  :class="{ disabled: detailToggleDisabled || installingId === selected.id }"
                  :title="detailToggleTitle(selected)"
                >
                  <input
                    type="checkbox"
                    :checked="detailToggleChecked"
                    :disabled="detailToggleDisabled || installingId === selected.id"
                    @change="handleDetailToggle"
                  />
                  <span class="switch-track" />
                </label>
                <button class="icon-btn" :title="t('extensions.common.close')" @click="closeDetail">
                  <X :size="16" />
                </button>
              </div>
            </header>

            <div class="detail-body">
              <div v-if="detailLoading" class="state-row">
                <Loader2 :size="16" class="spin" />
                <span>{{ t('extensions.common.loading') }}</span>
              </div>
              <MarkdownRenderer v-else-if="selectedContent" :content="selectedContent" />
              <p v-else class="detail-empty">{{ selected.description }}</p>
            </div>

            <footer class="detail-footer">
              <button
                v-if="selected.installed && canUninstall(selected)"
                class="danger-ghost-btn"
                :disabled="!!installingId"
                @click="uninstallItem(selected)"
              >
                <Trash2 :size="14" />
                {{ t('extensions.common.uninstall') }}
              </button>
              <span v-else />
              <button
                class="try-btn"
                :disabled="!selected.installed"
                @click="tryNow(selected)"
              >
                {{ t('extensions.skills.tryNow') }}
              </button>
            </footer>
          </div>
        </div>
      </Transition>
    </Teleport>

    <CreateSkillDialog v-model:open="showCreate" @create="handleCreate" />
    <InstallScopeDialog
      v-model:open="showScopeDialog"
      :skill-name="pendingInstall?.name || ''"
      @confirm="handleScopeConfirm"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { Search, Plus, Loader2, X, Zap, Package, Trash2, RefreshCw, AlertTriangle } from 'lucide-vue-next'
import MarkdownRenderer from '@/components/common/MarkdownRenderer.vue'
import CreateSkillDialog from '@/components/skills/CreateSkillDialog.vue'
import InstallScopeDialog from '@/components/skills/InstallScopeDialog.vue'
import { useAppStore } from '@/stores/app'
import { useDialog } from '@/composables/useDialog'
import { CATEGORIES, useLocalSkillsStore, type LocalSkill, type LocalSkillBundle, type LocalSkillPack } from '@/stores/localSkills'
import { useSkillsStore, type Skill, type MarketplaceSkill } from '@/stores/skills'

type SkillTab = 'library' | 'market' | 'installed'

interface SkillItem {
  id: string
  name: string
  description: string
  content: string
  kind: 'library' | 'bundle' | 'pack' | 'market' | 'installed'
  installed: boolean
  /** For installed disk skills: false when toggled off with the `.disabled` suffix. */
  enabled?: boolean
  scope?: 'global' | 'project'
  category?: string
  accent: string
  localSkill?: LocalSkill
  localBundle?: LocalSkillBundle
  localPack?: LocalSkillPack
  marketplace?: MarketplaceSkill
  installedSkill?: Skill
}

const { t } = useI18n()
const appStore = useAppStore()
const localStore = useLocalSkillsStore()
const skillsStore = useSkillsStore()
const { showAlert, showConfirm } = useDialog()

const tabs: Array<{ id: SkillTab; labelKey: string }> = [
  { id: 'library', labelKey: 'extensions.skills.tabs.library' },
  { id: 'market', labelKey: 'extensions.skills.tabs.market' },
  { id: 'installed', labelKey: 'extensions.skills.tabs.installed' },
]

const activeTab = ref<SkillTab>('library')
const search = ref('')
const showCreate = ref(false)
const showScopeDialog = ref(false)
const pendingInstall = ref<SkillItem | null>(null)
const selected = ref<SkillItem | null>(null)
const detailLoading = ref(false)
const installingId = ref<string | null>(null)

const CATEGORY_ALIASES: Record<string, string> = {
  design: 'creative',
  productivity: 'office',
  documents: 'office',
  document: 'office',
  coding: 'development',
  dev: 'development',
  security: 'devops',
}

const cwd = () => appStore.projectRoot || undefined
const projectName = computed(() => {
  const root = appStore.projectRoot || ''
  const part = root.split(/[\\/]/).filter(Boolean).pop()
  return part || ''
})

const searchPlaceholder = computed(() => {
  if (activeTab.value === 'market') return t('extensions.skills.searchMarket')
  if (activeTab.value === 'installed') return t('extensions.skills.searchInstalled')
  return t('extensions.skills.searchLibrary')
})

const loadingActive = computed(() => {
  if (activeTab.value === 'library') return localStore.loading
  if (activeTab.value === 'market') return skillsStore.marketplaceLoading
  return skillsStore.loading
})

const libraryItems = computed<SkillItem[]>(() =>
  localStore.skills
    .filter(skill => !skill.bundleId && !skill.packId)
    .map(skill => ({
      id: `lib:${skill.name}`,
      name: skill.name,
      description: skill.description,
      content: skill.content,
      kind: 'library' as const,
      installed: skill.isInstalled,
      scope: skill.installedScope,
      category: skill.category,
      accent: '#7c5cff',
      localSkill: skill,
    })),
)

const libraryBundleItems = computed<SkillItem[]>(() =>
  localStore.bundles.map(bundle => ({
    id: `bundle:${bundle.id}`,
    name: bundle.name,
    description: bundle.description || '',
    content: buildBundlePreview(bundle),
    kind: 'bundle' as const,
    installed: bundle.isInstalled,
    scope: bundle.installedScope === 'mixed' ? undefined : bundle.installedScope,
    category: bundle.category,
    accent: '#0ea5e9',
    localBundle: bundle,
  })),
)

const libraryPackItems = computed<SkillItem[]>(() =>
  localStore.packs.map(pack => ({
    id: `pack:${pack.id}`,
    name: pack.name,
    description: pack.description || '',
    content: buildPackPreview(pack),
    kind: 'pack' as const,
    installed: pack.installedCount > 0 && pack.installedCount >= pack.skillCount,
    category: pack.category,
    accent: '#10b981',
    localPack: pack,
  })),
)

const allLibraryItems = computed<SkillItem[]>(() => [
  ...libraryBundleItems.value,
  ...libraryPackItems.value,
  ...libraryItems.value,
])

function formatCount(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`
  return String(count)
}

const marketItems = computed<SkillItem[]>(() => {
  // Deduplicate forks of the same skill (keep the most-installed one) and sort by installs.
  const sorted = [...skillsStore.marketplaceSkills].sort((a, b) => (b.installs || 0) - (a.installs || 0))
  const seen = new Set<string>()
  const items: SkillItem[] = []
  for (const skill of sorted) {
    const key = (skill.skillId || skill.name || skill.id || '').toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    const installed = !!skill.isInstalled ||
      skillsStore.skills.some(s => s.name === key || s.name === skill.name)
    items.push({
      id: `market:${skill.id}`,
      name: skill.name || skill.skillId,
      description: `${t('extensions.common.installs', { count: formatCount(skill.installs || 0) })} · ${skill.source}`,
      content: '',
      kind: 'market',
      installed,
      accent: '#f59e0b',
      marketplace: skill,
    })
  }
  return items
})

const installedItems = computed<SkillItem[]>(() => {
  const items: SkillItem[] = []
  const seen = new Set<string>()
  for (const skill of skillsStore.skills) {
    const key = `${skill.source}:${skill.installedSource || ''}:${skill.name}`
    if (seen.has(key)) continue
    seen.add(key)
    const accent = skill.source === 'plugin' ? '#0ea5e9' : skill.source === 'builtin' ? '#10b981' : '#7c5cff'
    items.push({
      id: `installed:${key}`,
      name: skill.name,
      description: skill.description,
      content: skill.content,
      kind: 'installed',
      installed: true,
      enabled: skill.enabled !== false,
      scope: skill.source === 'global' || skill.source === 'installed' ? 'global' : skill.source === 'project' ? 'project' : undefined,
      category: skill.source,
      accent,
      installedSkill: skill,
    })
  }
  return items
})

function normalizeCategory(category?: string): string {
  if (!category) return 'other'
  const id = category.trim().toLowerCase()
  const mapped = CATEGORY_ALIASES[id] || id
  return CATEGORIES.some(cat => cat.id === mapped && cat.id !== 'all') ? mapped : 'other'
}

const groups = computed<Array<{ key: string; label: string; items: SkillItem[] }>>(() => {
  const query = search.value.trim().toLowerCase()
  const match = (item: SkillItem) =>
    !query || item.name.toLowerCase().includes(query) || item.description.toLowerCase().includes(query)

  if (activeTab.value === 'library') {
    const matched = allLibraryItems.value.filter(match)
    return CATEGORIES
      .filter(cat => cat.id !== 'all')
      .map(cat => ({
        key: cat.id,
        label: t(cat.labelKey),
        items: matched.filter(item => normalizeCategory(item.category) === cat.id),
      }))
      .filter(group => group.items.length > 0)
  }
  if (activeTab.value === 'market') {
    return [{ key: 'market', label: '', items: marketItems.value.filter(match) }]
  }

  const installed = installedItems.value.filter(match)
  const projectLabel = projectName.value
    ? t('extensions.skills.projectsSkills', { name: projectName.value })
    : t('extensions.common.scopeProject')
  return [
    { key: 'project', label: projectLabel, items: installed.filter(i => i.installedSkill?.source === 'project') },
    { key: 'global', label: t('extensions.skills.globalSkills'), items: installed.filter(i => i.installedSkill?.source === 'global' || i.installedSkill?.source === 'installed') },
    { key: 'plugin', label: t('extensions.skills.pluginSkills'), items: installed.filter(i => i.installedSkill?.source === 'plugin') },
    { key: 'builtin', label: t('extensions.skills.builtinSkills'), items: installed.filter(i => i.installedSkill?.source === 'builtin') },
  ].filter(group => group.items.length > 0)
})

const totalVisible = computed(() => groups.value.reduce((sum, group) => sum + group.items.length, 0))

const selectedContent = computed(() => stripFrontMatter(selected.value?.content || ''))

const detailToggleDisabled = computed(() => {
  const item = selected.value
  if (!item) return true
  if (item.kind === 'installed') return !canToggleEnabled(item)
  return false
})

const detailToggleChecked = computed(() => {
  const item = selected.value
  if (!item) return false
  if (item.kind === 'installed') return item.enabled !== false
  return item.installed
})

function detailToggleTitle(item: SkillItem): string {
  if (item.kind === 'installed') {
    if (!canToggleEnabled(item)) return t('extensions.skills.toggleUnavailable')
    return item.enabled !== false
      ? t('extensions.skills.disableSkill')
      : t('extensions.skills.enableSkill')
  }
  return item.installed ? t('extensions.common.uninstall') : t('extensions.common.install')
}

/** Built-in and plugin skills are owned by the CLI/plugin layer and cannot be toggled on disk. */
function canToggleEnabled(item: SkillItem): boolean {
  const skill = item.installedSkill
  if (!skill) return false
  if (skill.source === 'builtin' || skill.source === 'plugin') return false
  if (!skill.filePath || skill.filePath.startsWith('builtin://')) return false
  return true
}

function stripFrontMatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/, '').trimStart()
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(normalized)
  return match ? normalized.slice(match[0].length) : normalized
}

function buildBundlePreview(bundle: LocalSkillBundle): string {
  const lines = [`# ${bundle.name}`]
  if (bundle.description) lines.push('', bundle.description)
  lines.push('', `${bundle.version || 'unknown'} · ${bundle.author || ''}`)
  return lines.join('\n')
}

function buildPackPreview(pack: LocalSkillPack): string {
  const lines = [`# ${pack.name}`]
  if (pack.description) lines.push('', pack.description)
  const names = localStore.getPackSkills(pack.id).map(skill => `- ${skill.name}`)
  if (names.length) lines.push('', ...names)
  return lines.join('\n')
}

function detailTypeLabel(item: SkillItem): string {
  if (item.kind === 'bundle') return t('extensions.skills.detailTypeBundle')
  if (item.kind === 'pack') return t('extensions.skills.detailTypePack')
  return t('extensions.skills.detailTypeSkill')
}

function requestInstall(item: SkillItem) {
  pendingInstall.value = item
  showScopeDialog.value = true
}

async function ensureLocalLoaded(force = false) {
  if (force) {
    await localStore.fetchLocalSkills(cwd())
    return
  }
  await localStore.ensureLocalSkills(cwd())
}

async function ensureSkillsLoaded(force = false) {
  if (force) {
    await skillsStore.fetchSkills(cwd())
    return
  }
  await skillsStore.ensureSkills(cwd())
}

async function refreshAll() {
  await Promise.all([
    ensureLocalLoaded(true),
    ensureSkillsLoaded(true),
  ])
}

async function installItem(item: SkillItem, scope: 'global' | 'project'): Promise<boolean> {
  installingId.value = item.id
  try {
    if (item.kind === 'library' && item.localSkill) {
      await localStore.installSkill(item.localSkill.name, scope, cwd())
    } else if (item.kind === 'bundle' && item.localBundle) {
      await localStore.installBundle(item.localBundle.id, scope, cwd())
    } else if (item.kind === 'pack' && item.localPack) {
      const pack = item.localPack
      const packSkills = localStore.getPackSkills(pack.id).filter(s => !s.isInstalled)
      const results = await localStore.installPackSkills(
        packSkills.map(s => ({ name: s.name, skillPath: s.skillPath })),
        scope,
        cwd(),
      )
      const failed = results.find(r => !r.success)
      if (failed) throw new Error(failed.error || failed.name)
    } else if (item.kind === 'market' && item.marketplace) {
      const result = await skillsStore.installMarketplaceSkill(
        item.marketplace.source,
        item.marketplace.skillId,
        scope === 'global',
        cwd(),
      )
      if (!result?.success) throw new Error(result?.error || 'install failed')
    }
    await refreshAll()
    if (selected.value?.id === item.id) {
      selected.value = { ...item, installed: true, scope }
    }
    return true
  } catch (err) {
    await showAlert(t('extensions.skills.installFailed', { error: err instanceof Error ? err.message : String(err) }))
    return false
  } finally {
    installingId.value = null
  }
}

function handleScopeConfirm(scope: 'global' | 'project') {
  const item = pendingInstall.value
  pendingInstall.value = null
  if (item) void installItem(item, scope)
}

function canUninstall(item: SkillItem): boolean {
  if (item.kind === 'library' || item.kind === 'bundle' || item.kind === 'pack') return true
  if (item.kind === 'market') return item.installed
  if (item.kind === 'installed' && item.installedSkill) {
    return item.installedSkill.source !== 'builtin' && item.installedSkill.source !== 'plugin'
  }
  return false
}

async function uninstallItem(item: SkillItem): Promise<boolean> {
  if (!await showConfirm(t('extensions.common.uninstallConfirm', { name: item.name }), { variant: 'danger' })) return false
  installingId.value = item.id
  try {
    if (item.kind === 'library' && item.localSkill) {
      await localStore.uninstallSkill(item.localSkill.name, cwd())
    } else if (item.kind === 'bundle' && item.localBundle) {
      await localStore.uninstallBundle(item.localBundle.name, cwd())
    } else if (item.kind === 'pack' && item.localPack) {
      for (const skill of localStore.getPackSkills(item.localPack.id).filter(s => s.isInstalled)) {
        await localStore.uninstallSkill(skill.name, cwd())
      }
    } else if (item.kind === 'market' && item.marketplace) {
      const installed = skillsStore.skills.find(s =>
        s.name === item.marketplace?.skillId || s.name === item.name,
      )
      if (installed && installed.source !== 'builtin' && installed.source !== 'plugin') {
        await skillsStore.deleteSkill(installed)
      } else {
        await skillsStore.uninstallMarketplaceSkill(item.marketplace.skillId || item.name, true, cwd())
      }
    } else if (item.kind === 'installed' && item.installedSkill) {
      await skillsStore.deleteSkill(item.installedSkill)
    }
    await refreshAll()
    if (selected.value?.id === item.id) {
      if (item.kind === 'installed') {
        closeDetail()
      } else {
        selected.value = { ...item, installed: false, scope: undefined }
      }
    }
    return true
  } catch (err) {
    await showAlert(t('extensions.skills.uninstallFailed', { error: err instanceof Error ? err.message : String(err) }))
    return false
  } finally {
    installingId.value = null
  }
}

function openDetail(item: SkillItem) {
  selected.value = item
  if (item.kind === 'market' && item.marketplace && !item.content) {
    detailLoading.value = true
    void skillsStore.fetchMarketplaceReadme(item.marketplace.source, item.marketplace.skillId).then(readme => {
      if (selected.value?.id === item.id && readme) {
        selected.value = { ...selected.value, content: readme }
      }
      detailLoading.value = false
    })
  }
}

function closeDetail() {
  selected.value = null
  detailLoading.value = false
}

async function handleDetailToggle(event: Event) {
  const input = event.target as HTMLInputElement
  const item = selected.value
  if (!item) return
  if (item.kind === 'installed') {
    const skill = item.installedSkill
    if (!skill || !canToggleEnabled(item)) {
      input.checked = item.enabled !== false
      return
    }
    const nextEnabled = input.checked
    try {
      await skillsStore.setSkillEnabled(skill, nextEnabled, cwd())
      selected.value = { ...item, enabled: nextEnabled }
    } catch (err) {
      input.checked = item.enabled !== false
      await showAlert(t('extensions.skills.toggleFailed', {
        error: err instanceof Error ? err.message : String(err),
      }))
    }
    return
  }
  if (item.installed) {
    const removed = await uninstallItem(item)
    if (!removed) input.checked = true
  } else {
    input.checked = false
    requestInstall(item)
  }
}

function tryNow(item: SkillItem) {
  const command = item.name.split(':').pop() || item.name
  appStore.closeExtensions()
  appStore.pushToInput({ text: `/${command} `, replace: false })
}

async function handleCreate(name: string, scope: 'global' | 'project', content: string) {
  try {
    await skillsStore.createSkill(name, scope, content, cwd())
    showCreate.value = false
    await refreshAll()
  } catch (err) {
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

let marketTimer: ReturnType<typeof setTimeout> | undefined
async function runMarketSearch() {
  await skillsStore.searchMarketplace(search.value.trim())
}
function handleSearchEnter() {
  if (activeTab.value === 'market') void runMarketSearch()
}

watch(activeTab, tab => {
  if (tab === 'installed') void ensureSkillsLoaded()
  if (tab === 'library') void ensureLocalLoaded()
  if (tab === 'market') {
    void ensureSkillsLoaded()
    if (skillsStore.marketplaceSkills.length === 0 && !skillsStore.marketplaceLoading) void runMarketSearch()
  }
})

watch(search, () => {
  if (activeTab.value !== 'market') return
  if (marketTimer) clearTimeout(marketTimer)
  marketTimer = setTimeout(() => { void runMarketSearch() }, 400)
})

onMounted(() => {
  void localStore.loadCustomDirectories()
  if (activeTab.value === 'library') {
    void ensureLocalLoaded()
  } else if (activeTab.value === 'installed') {
    void ensureSkillsLoaded()
  } else {
    void ensureSkillsLoaded()
    if (skillsStore.marketplaceSkills.length === 0 && !skillsStore.marketplaceLoading) void runMarketSearch()
  }
})
</script>

<style scoped lang="scss">
@use './extensions-shared' as *;

.warning-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
  padding: 9px 12px;
  border-radius: var(--radius-lg);
  background: var(--warning-glow);
  color: var(--warning);
  font-size: var(--text-sm);
}

.banner-action {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: auto;
  padding: 4px 10px;
  border: 1px solid currentColor;
  border-radius: var(--radius-md);
  background: transparent;
  color: inherit;
  font-size: var(--text-2xs);
  cursor: pointer;

  &:disabled {
    opacity: 0.6;
    cursor: default;
  }
}
</style>
