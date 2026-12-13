<template>
  <div class="team-search-bar" :class="{ 'has-results': showResults }">
    <Search :size="13" />
    <input
      ref="inputRef"
      v-model="query"
      type="text"
      class="team-search-input"
      :placeholder="t('team.searchPlaceholder')"
      :aria-label="t('team.searchPlaceholder')"
      data-testid="team-search-input"
      @keyup.escape="clear"
      @focus="focused = true"
      @blur="onBlur"
    />
    <button
      v-if="query"
      class="team-search-clear"
      :aria-label="t('common.cancel')"
      data-testid="team-search-clear"
      @click="clear"
    >
      <X :size="11" />
    </button>
  </div>
  <!-- 搜索结果下拉 -->
  <Transition name="team-search-results">
    <div
      v-if="showResults"
      class="team-search-results"
      data-testid="team-search-results"
      role="listbox"
      :aria-label="t('team.searchPlaceholder')"
    >
      <p v-if="isSearchEmpty(results)" class="team-search-empty">{{ t('team.searchEmpty') }}</p>
      <template v-else>
        <div v-if="results.teammates.length > 0" class="result-group">
          <span class="result-group-title">{{ t('team.searchSectionTeammates') }}</span>
          <button
            v-for="item in results.teammates"
            :key="item.id"
            class="result-item"
            role="option"
            @mousedown.prevent="onSelect('teammate', item.id)"
          >
            <span class="result-label">{{ item.label }}</span>
            <span v-if="item.subLabel" class="result-sub">{{ item.subLabel }}</span>
          </button>
        </div>
        <div v-if="results.channels.length > 0" class="result-group">
          <span class="result-group-title">{{ t('team.searchSectionChannels') }}</span>
          <button
            v-for="item in results.channels"
            :key="item.id"
            class="result-item"
            role="option"
            @mousedown.prevent="onSelect('channel', item.id)"
          >
            <Hash :size="12" />
            <span class="result-label">{{ item.label }}</span>
            <span v-if="item.subLabel" class="result-sub">{{ item.subLabel }}</span>
          </button>
        </div>
        <div v-if="results.workflows.length > 0" class="result-group">
          <span class="result-group-title">{{ t('team.searchSectionWorkflows') }}</span>
          <button
            v-for="item in results.workflows"
            :key="item.id"
            class="result-item"
            role="option"
            @mousedown.prevent="onSelect('workflow', item.id)"
          >
            <Workflow :size="12" />
            <span class="result-label">{{ item.label }}</span>
            <span class="result-sub">{{ item.subLabel }}</span>
          </button>
        </div>
      </template>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Search, X, Hash, Workflow } from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import { useChannelStore } from '@/stores/channel'
import { useWorkflowRunStore } from '@/stores/workflowRun'
import { searchTeam, isSearchEmpty, type TeamSearchResults, type TeamSearchKind } from '@/utils/teamSearch'
import { EMPTY_WORKFLOW_GRAPH, type WorkflowSummary } from '@/shared/channels/team'

const { t } = useI18n()
const teamStore = useTeamStore()
const channelStore = useChannelStore()
const workflowRunStore = useWorkflowRunStore()

const query = ref('')
const focused = ref(false)
const inputRef = ref<HTMLInputElement | null>(null)

/** 工作流定义列表：从 workflowRun store 的运行历史中提取不重复的 workflow 定义。
 * PA-26 搜索只做客户端过滤，不新增 IPC 命令。 */
const workflows = computed<WorkflowSummary[]>(() => {
  // 从 runs 中提取 workflow 定义摘要（name + state）
  return workflowRunStore.runs.reduce<WorkflowSummary[]>((acc, run) => {
    const wfId = run.workflowId
    if (!acc.some((w) => w.id === wfId)) {
      try {
        const snapshot = JSON.parse(run.snapshotJson) as { name?: string; state?: string }
        acc.push({
          id: wfId,
          teamId: run.teamId,
          name: snapshot.name ?? wfId,
          state: (snapshot.state as WorkflowSummary['state']) ?? 'active',
          steps: [],
          graph: EMPTY_WORKFLOW_GRAPH,
          createdAt: run.startedAt,
          updatedAt: run.startedAt,
        })
      } catch {
        // snapshot 解析失败，跳过
      }
    }
    return acc
  }, [])
})

const results = computed<TeamSearchResults>(() =>
  searchTeam(
    query.value,
    teamStore.teammates,
    channelStore.channels,
    workflows.value,
  ),
)

const showResults = computed(() => focused.value && query.value.trim() !== '')

function clear(): void {
  query.value = ''
  inputRef.value?.focus()
}

function onBlur(): void {
  // 延迟失焦以允许点击结果项
  setTimeout(() => {
    focused.value = false
  }, 150)
}

const emit = defineEmits<{
  select: [kind: TeamSearchKind, id: string]
}>()

function onSelect(kind: TeamSearchKind, id: string): void {
  emit('select', kind, id)
  clear()
  focused.value = false
}
</script>

<style scoped lang="scss">
.team-search-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  margin: 0 12px 6px;
  padding: 0 8px;
  flex-shrink: 0;
  color: var(--text-muted);
  background: var(--surface-glass);
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  transition: border-color var(--transition-fast);
  position: relative;

  &:focus-within {
    border-color: var(--accent-primary);
  }

  > svg {
    flex-shrink: 0;
  }
}

.team-search-input {
  flex: 1;
  min-width: 0;
  padding: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text-primary);
  font-size: 12.5px;
  font-family: inherit;

  &::placeholder {
    color: var(--text-muted);
  }
}

.team-search-clear {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    color: var(--text-primary);
    background: var(--surface-glass-hover);
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: 2px;
  }
}

.team-search-results {
  position: absolute;
  left: 12px;
  right: 12px;
  top: 100%;
  margin-top: 2px;
  max-height: 320px;
  overflow-y: auto;
  background: var(--bg-elevated);
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
  z-index: 100;
  padding: 4px;
  @include scrollbar-overlay;
}

.team-search-empty {
  padding: 12px 8px;
  font-size: 12px;
  color: var(--text-muted);
  text-align: center;
}

.result-group {
  display: flex;
  flex-direction: column;
  gap: 1px;

  & + .result-group {
    margin-top: 4px;
    border-top: 1px solid var(--surface-border);
    padding-top: 4px;
  }
}

.result-group-title {
  padding: 4px 8px 2px;
  font-size: 10px;
  font-weight: 600;
  color: var(--text-muted);
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.result-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  border-radius: var(--radius-sm);
  cursor: pointer;
  text-align: left;
  width: 100%;
  font-size: 12.5px;
  transition: background var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: 1px;
  }

  svg {
    flex-shrink: 0;
    color: var(--text-muted);
  }
}

.result-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.result-sub {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-muted);
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.team-search-results-enter-active {
  transition: all 0.15s ease-out;
}
.team-search-results-leave-active {
  transition: all 0.1s ease-out;
}
.team-search-results-enter-from {
  opacity: 0;
  transform: translateY(-4px);
}
.team-search-results-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
</style>
