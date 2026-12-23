<template>
  <div class="ext-panel">
    <header class="panel-header">
      <div>
        <h2 class="panel-title">{{ t('extensions.agents.title') }}</h2>
        <p class="panel-desc">{{ t('extensions.agents.description') }}</p>
      </div>
      <div class="segmented">
        <button
          class="segmented-btn"
          :class="{ active: activeTab === 'library' }"
          @click="activeTab = 'library'"
        >
          {{ t('extensions.agents.tabs.library') }}
        </button>
        <button
          class="segmented-btn"
          :class="{ active: activeTab === 'installed' }"
          @click="activeTab = 'installed'"
        >
          {{ t('extensions.agents.tabs.installed') }}
        </button>
      </div>
    </header>

    <div class="toolbar">
      <div class="search-box">
        <Search :size="14" />
        <input v-model="search" type="text" :placeholder="t('extensions.agents.search')" />
      </div>
    </div>

    <div class="panel-scroll">
      <div v-if="agentsStore.loading" class="state-row">
        <Loader2 :size="16" class="spin" />
        <span>{{ t('extensions.common.loading') }}</span>
      </div>

      <template v-else>
        <!-- Featured cards (screenshot 5) -->
        <section v-if="activeTab === 'library' && featuredAgents.length" class="card-section">
          <div class="section-title">
            <span>{{ t('extensions.agents.featured') }}</span>
          </div>
          <div class="featured-grid">
            <div
              v-for="agent in featuredAgents"
              :key="`featured:${agent.name}`"
              class="featured-card"
              @click="openDetail(agent)"
            >
              <div class="featured-top">
                <div class="card-icon agent-icon">
                  <Bot :size="18" />
                </div>
                <button
                  v-if="!agent.isInstalled"
                  class="card-add-btn"
                  :disabled="agentsStore.installingName === agent.name"
                  @click.stop="quickInstall(agent)"
                >
                  <Loader2 v-if="agentsStore.installingName === agent.name" :size="12" class="spin" />
                  <Plus v-else :size="12" />
                  {{ t('extensions.common.add') }}
                </button>
                <span v-else class="badge installed">{{ t('extensions.common.installed') }}</span>
              </div>
              <div class="featured-name">{{ displayName(agent) }}</div>
              <div class="featured-author">
                {{ t('extensions.common.author', { name: t('extensions.agents.defaultAuthor') }) }}
              </div>
              <p class="card-desc">{{ displayDescription(agent) }}</p>
              <div class="featured-meta">
                {{ t('extensions.agents.skillCount', { count: agent.skills?.length || 0 }) }}
              </div>
            </div>
          </div>
        </section>

        <!-- Category sections -->
        <section v-for="group in groups" :key="group.key" class="card-section">
          <div v-if="group.label" class="section-title">
            <span>{{ group.label }}</span>
            <span class="section-count">{{ group.items.length }}</span>
          </div>
          <div v-if="group.items.length" class="card-grid">
            <div
              v-for="agent in group.items"
              :key="`${group.key}:${agent.name}`"
              class="ext-card"
              @click="openDetail(agent)"
            >
              <div class="card-icon agent-icon">
                <Bot :size="18" />
              </div>
              <div class="card-body">
                <div class="card-title-row">
                  <span class="card-name">{{ displayName(agent) }}</span>
                  <span class="author-inline">
                    {{ t('extensions.common.author', { name: t('extensions.agents.defaultAuthor') }) }}
                  </span>
                </div>
                <p class="card-desc">{{ displayDescription(agent) }}</p>
              </div>
              <button
                v-if="!agent.isInstalled"
                class="card-add-btn"
                :disabled="agentsStore.installingName === agent.name"
                @click.stop="quickInstall(agent)"
              >
                <Loader2 v-if="agentsStore.installingName === agent.name" :size="12" class="spin" />
                <Plus v-else :size="12" />
                {{ t('extensions.common.add') }}
              </button>
              <span v-else class="scope-tag">
                {{ agent.installedScope === 'global' ? t('extensions.common.scopeGlobal') : t('extensions.common.scopeProject') }}
              </span>
            </div>
          </div>
        </section>

        <div v-if="groups.every(g => g.items.length === 0) && !featuredAgents.length" class="empty-state">
          <Bot :size="32" />
          <p>{{ t('extensions.agents.noResults') }}</p>
        </div>
      </template>
    </div>

    <!-- Detail modal -->
    <Teleport to="body">
      <Transition name="dialog">
        <div v-if="selected" class="detail-overlay" @click.self="selected = null">
          <div class="detail-modal">
            <header class="detail-header">
              <div class="detail-icon agent-icon">
                <Bot :size="20" />
              </div>
              <div class="detail-heading">
                <div class="detail-name-row">
                  <h3>{{ displayName(selected) }}</h3>
                  <span class="detail-type">{{ t('extensions.nav.agents') }}</span>
                </div>
                <p class="detail-desc">{{ displayDescription(selected) }}</p>
              </div>
              <div class="detail-header-actions">
                <button class="icon-btn" :title="t('extensions.common.close')" @click="selected = null">
                  <X :size="16" />
                </button>
              </div>
            </header>

            <div class="detail-body">
              <MarkdownRenderer v-if="promptBody" :content="promptBody" />
              <p v-else class="detail-empty">{{ displayDescription(selected) }}</p>
              <section v-if="displayPrompts(selected).length" class="prompt-section">
                <div class="prompt-section-title">{{ t('extensions.agents.recommendedPrompts') }}</div>
                <ul class="prompt-list">
                  <li v-for="(prompt, idx) in displayPrompts(selected)" :key="idx">{{ prompt }}</li>
                </ul>
              </section>
            </div>

            <footer class="detail-footer agent-footer">
              <template v-if="selected.isInstalled">
                <button class="danger-ghost-btn" @click="uninstallSelected">
                  <Trash2 :size="14" />
                  {{ t('extensions.common.uninstall') }}
                </button>
                <span class="scope-tag">
                  {{ selected.installedScope === 'global' ? t('extensions.common.scopeGlobal') : t('extensions.common.scopeProject') }}
                </span>
              </template>
              <template v-else>
                <div class="scope-toggle">
                  <button
                    class="scope-option"
                    :class="{ active: detailScope === 'project' }"
                    @click="detailScope = 'project'"
                  >
                    {{ t('extensions.common.scopeProject') }}
                  </button>
                  <button
                    class="scope-option"
                    :class="{ active: detailScope === 'global' }"
                    @click="detailScope = 'global'"
                  >
                    {{ t('extensions.common.scopeGlobal') }}
                  </button>
                </div>
                <button
                  class="primary-btn"
                  :disabled="agentsStore.installingName === selected.name"
                  @click="installSelected"
                >
                  <Loader2 v-if="agentsStore.installingName === selected.name" :size="14" class="spin" />
                  {{ t('extensions.common.install') }}
                </button>
              </template>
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
import { Search, Loader2, Bot, X, Trash2, Plus } from 'lucide-vue-next'
import MarkdownRenderer from '@/components/common/MarkdownRenderer.vue'
import { useAgentsStore, AGENT_CATEGORIES, type AgentDef } from '@/stores/agents'
import { useAppStore } from '@/stores/app'
import { useDialog } from '@/composables/useDialog'

type AgentsTab = 'library' | 'installed'

const { t, locale } = useI18n()
const agentsStore = useAgentsStore()
const appStore = useAppStore()
const { showAlert, showConfirm } = useDialog()

const activeTab = ref<AgentsTab>('library')
const search = ref('')
const selected = ref<AgentDef | null>(null)
const detailScope = ref<'global' | 'project'>('project')

const cwd = () => appStore.projectRoot || undefined
const isZh = computed(() => String(locale.value).toLowerCase().startsWith('zh'))

function displayName(agent: AgentDef): string {
  return isZh.value && agent.nameZh ? agent.nameZh : agent.name
}

function displayDescription(agent: AgentDef): string {
  return isZh.value && agent.descriptionZh ? agent.descriptionZh : agent.description
}

function displayPrompts(agent: AgentDef): string[] {
  if (isZh.value && agent.recommendedPromptsZh?.length) return agent.recommendedPromptsZh
  return agent.recommendedPrompts || []
}

function matchesAgentQuery(agent: AgentDef, query: string): boolean {
  if (!query) return true
  return [agent.name, agent.nameZh, agent.description, agent.descriptionZh]
    .some(value => value?.toLowerCase().includes(query))
}

const promptBody = computed(() => {
  const content = (selected.value?.content || '').replace(/^\uFEFF/, '').trimStart()
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(content)
  return match ? content.slice(match[0].length) : content
})

const filteredLibrary = computed(() => {
  const query = search.value.trim().toLowerCase()
  return agentsStore.libraryAgents.filter(agent => matchesAgentQuery(agent, query))
})

const featuredAgents = computed(() =>
  activeTab.value === 'library' && !search.value.trim()
    ? filteredLibrary.value.slice(0, 3)
    : [],
)

function categoryLabel(id: string): string {
  return t(`extensions.agents.agentCategories.${id}`)
}

const groups = computed<Array<{ key: string; label: string; items: AgentDef[] }>>(() => {
  if (activeTab.value === 'library') {
    const featuredNames = new Set(featuredAgents.value.map(agent => agent.name))
    const categories = AGENT_CATEGORIES.filter(cat => cat.id !== 'all')
    return categories
      .map(cat => ({
        key: cat.id,
        label: categoryLabel(cat.id),
        items: filteredLibrary.value.filter(agent => agent.category === cat.id && !featuredNames.has(agent.name)),
      }))
      .filter(group => group.items.length > 0)
  }

  const query = search.value.trim().toLowerCase()
  const installed = agentsStore.installedAgents.filter(agent => matchesAgentQuery(agent, query))
  return [
    {
      key: 'project',
      label: t('extensions.agents.projectAgents', {
        name: appStore.projectRoot?.split(/[\\/]/).filter(Boolean).pop() || t('extensions.common.scopeProject'),
      }),
      items: installed.filter(agent => agent.installedScope === 'project'),
    },
    {
      key: 'global',
      label: t('extensions.agents.globalAgents'),
      items: installed.filter(agent => agent.installedScope === 'global'),
    },
  ].filter(group => group.items.length > 0)
})

function openDetail(agent: AgentDef) {
  selected.value = agent
  detailScope.value = agent.installedScope || 'project'
}

async function quickInstall(agent: AgentDef) {
  try {
    await agentsStore.installAgent(agent.name, 'project', cwd())
  } catch (err) {
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

async function installSelected() {
  if (!selected.value) return
  const name = selected.value.name
  try {
    await agentsStore.installAgent(name, detailScope.value, cwd())
    if (selected.value?.name === name) {
      selected.value = agentsStore.libraryAgents.find(a => a.name === name) || { ...selected.value, isInstalled: true, installedScope: detailScope.value }
    }
  } catch (err) {
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

async function uninstallSelected() {
  if (!selected.value?.installedScope) return
  const name = selected.value.name
  if (!await showConfirm(t('extensions.common.uninstallConfirm', { name }), { variant: 'danger' })) return
  try {
    await agentsStore.uninstallAgent(name, selected.value.installedScope, cwd())
    selected.value = null
  } catch (err) {
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

let agentsFetchedCwd: string | null = null

onMounted(() => {
  const key = cwd() ?? ''
  if (agentsFetchedCwd === key) return
  agentsFetchedCwd = key
  void agentsStore.fetchLibrary(cwd())
  void agentsStore.fetchInstalled(cwd())
})
</script>

<style scoped lang="scss">
@use './extensions-shared' as *;

.agent-icon {
  background: rgba(124, 92, 255, 0.16);
  color: #8b74ff;
}

.featured-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

@media (max-width: 760px) {
  .featured-grid {
    grid-template-columns: 1fr;
  }
}

.featured-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 14px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  cursor: pointer;
  min-width: 0;
  transition: border-color 0.15s, background 0.15s;

  &:hover {
    border-color: var(--surface-border-strong);
    background: var(--bg-hover);
  }
}

.featured-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 2px;
}

.featured-name {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-primary);
}

.featured-author,
.author-inline {
  font-size: var(--text-2xs);
  color: var(--text-muted);
  white-space: nowrap;
}

.featured-meta {
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}

.prompt-section {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--border-subtle);
}

.prompt-section-title {
  margin-bottom: 8px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.prompt-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: var(--text-sm);
  line-height: 1.45;
  color: var(--text-secondary);
}

.agent-footer {
  justify-content: space-between;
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
</style>
