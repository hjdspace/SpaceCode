<template>
  <Teleport to="body">
    <div class="modal-overlay" @click.self="$emit('close')">
      <div class="modal-container create-channel-modal">
        <!-- 头部 -->
        <div class="modal-header">
          <h2 class="modal-title">{{ t('sidebar.botView.createChannel.title') }}</h2>
          <button class="modal-close" :aria-label="t('common.close')" @click="$emit('close')">
            <X :size="18" />
          </button>
        </div>

        <!-- 主体 -->
        <div class="modal-body">
          <!-- 频道名称 -->
          <label class="field">
            <span class="field-label">{{ t('sidebar.botView.createChannel.channelName') }}</span>
            <div class="channel-name-row">
              <Hash :size="16" class="channel-name-icon" />
              <input
                v-model="channelName"
                class="field-input channel-name-input"
                :placeholder="t('sidebar.botView.createChannel.namePlaceholder')"
                data-testid="create-channel-name"
              />
            </div>
          </label>

          <!-- 频道描述（可选） -->
          <label class="field">
            <span class="field-label">{{ t('sidebar.botView.createChannel.purpose') }}</span>
            <input
              v-model="channelPurpose"
              class="field-input"
              :placeholder="t('sidebar.botView.createChannel.purposePlaceholder')"
            />
          </label>

          <!-- 选择成员 -->
          <div class="member-section">
            <div class="member-header">
              <span class="member-title">{{ t('sidebar.botView.createChannel.selectMembers') }}</span>
              <span class="member-count">{{ selectedMembers.size }} {{ t('sidebar.botView.createChannel.selected') }}</span>
            </div>

            <!-- 搜索框 -->
            <div class="member-search-bar">
              <Search :size="13" />
              <input
                v-model="memberSearch"
                type="text"
                class="member-search-input"
                :placeholder="t('sidebar.botView.createChannel.searchMembers')"
              />
              <button v-if="memberSearch" class="search-clear" @click="memberSearch = ''">
                <X :size="11" />
              </button>
            </div>

            <!-- 成员列表 -->
            <div class="member-list">
              <p v-if="teammates.length === 0" class="member-empty">
                {{ t('sidebar.botView.createChannel.noTeammates') }}
              </p>
              <button
                v-for="tm in filteredTeammates"
                :key="tm.id"
                type="button"
                class="member-row"
                :class="{ selected: selectedMembers.has(tm.id) }"
                @click="toggleMember(tm.id)"
              >
                <TeammateAvatar
                  :seed="tm.avatarSeed"
                  :hue="tm.avatarHue"
                  :color="tm.avatarColor"
                  :url="tm.avatarUrl"
                  :shape="tm.avatarShape"
                  :face="tm.avatarFace"
                  :size="32"
                  :label="tm.name"
                />
                <span class="member-info">
                  <span class="member-name">{{ tm.name }}</span>
                  <span v-if="tm.title" class="member-role">{{ tm.title }}</span>
                </span>
                <span class="member-check" :class="{ checked: selectedMembers.has(tm.id) }">
                  <Check v-if="selectedMembers.has(tm.id)" :size="14" />
                </span>
              </button>
            </div>

            <label class="coordinator-field">
              <span class="field-label">{{ t('sidebar.botView.createChannel.coordinator') }}</span>
              <select v-model="coordinatorId" class="field-input" :disabled="selectedTeammates.length === 0">
                <!-- 选项只显示名字：拼接 title 会超出宽度且原生弹层按最长选项撑宽 -->
                <option v-for="tm in selectedTeammates" :key="tm.id" :value="tm.id">
                  {{ tm.name }}
                </option>
              </select>
            </label>
          </div>
        </div>

        <!-- 底部操作 -->
        <footer class="modal-footer">
          <Transition name="feedback">
            <span v-if="errorText" class="error-line">{{ errorText }}</span>
          </Transition>
          <div class="footer-actions">
            <button class="btn btn-ghost" type="button" @click="$emit('close')">
              {{ t('common.cancel') }}
            </button>
            <button
              class="btn btn-primary"
              type="button"
              :disabled="creating || !canCreate"
              @click="create"
            >
              <Loader2 v-if="creating" :size="14" class="spin" />
              <Hash v-else :size="14" />
              <span>{{ creating ? t('sidebar.botView.createChannel.creating') : t('sidebar.botView.createChannel.create') }}</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { X, Hash, Search, Check, Loader2 } from 'lucide-vue-next'
import { api } from '@/services/electronAPI'
import { useTeamStore } from '@/stores/team'
import type { TeamCommand, TeamErrorPayload, TeammateSummary } from '@/shared/channels/team'
import TeammateAvatar from '../team/TeammateAvatar.vue'

const emit = defineEmits<{
  close: []
  created: []
}>()

const { t } = useI18n()
const teamStore = useTeamStore()

const channelName = ref('')
const channelPurpose = ref('')
const memberSearch = ref('')
const selectedMembers = reactive(new Set<string>())
const coordinatorId = ref<string | null>(null)
const creating = ref(false)
const errorText = ref('')

const teammates = computed<TeammateSummary[]>(() =>
  teamStore.teammates.filter((tm) => tm.archivedAt === null),
)

const filteredTeammates = computed(() => {
  const q = memberSearch.value.trim().toLowerCase()
  if (!q) return teammates.value
  return teammates.value.filter((tm) =>
    tm.name.toLowerCase().includes(q) ||
    (tm.title ?? '').toLowerCase().includes(q),
  )
})

const selectedTeammates = computed(() =>
  teammates.value.filter((teammate) => selectedMembers.has(teammate.id)),
)

const canCreate = computed(() => channelName.value.trim().length > 0 && selectedMembers.size > 0)

onMounted(() => {
  void teamStore.ensureLoaded()
})

function toggleMember(id: string) {
  if (selectedMembers.has(id)) {
    selectedMembers.delete(id)
    if (coordinatorId.value === id) coordinatorId.value = selectedTeammates.value[0]?.id ?? null
  } else {
    selectedMembers.add(id)
    if (!coordinatorId.value) coordinatorId.value = id
  }
}

function errorMessage(error: TeamErrorPayload): string {
  return error.known ? t(error.i18nKey, error.params) : t('team.errors.unknown')
}

async function create() {
  if (creating.value || !canCreate.value) return
  creating.value = true
  errorText.value = ''
  try {
    // 1. 创建频道
    const createCmd: TeamCommand = {
      type: 'team.channel.create',
      name: channelName.value.trim(),
      purpose: channelPurpose.value.trim() || undefined,
      coordinatorId: coordinatorId.value,
    }
    const createResult = await api.team.command(createCmd)
    if (!createResult.ok) {
      errorText.value = errorMessage(createResult.error)
      return
    }

    const channel = createResult.value as { id: string }
    const channelId = channel.id

    // 2. 添加选中的成员（队友身份）
    const addPromises: Promise<unknown>[] = []
    for (const memberId of selectedMembers) {
      addPromises.push(
        api.team.command({
          type: 'team.channel.addMember',
          channelId,
          memberId,
          role: 'agent',
        }),
      )
    }
    await Promise.all(addPromises)

    emit('created')
  } catch {
    errorText.value = t('team.errors.unknown')
  } finally {
    creating.value = false
  }
}
</script>

<style scoped lang="scss">
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.4);
  backdrop-filter: blur(4px);
}

.modal-container {
  width: 440px;
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
  border: 1px solid var(--surface-border);
  box-shadow: 0 12px 48px rgba(0, 0, 0, 0.2);
  overflow: hidden;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  border-bottom: 1px solid var(--surface-border);
  flex-shrink: 0;
}

.modal-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

.modal-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.modal-body {
  flex: 1;
  overflow-y: auto;
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  @include scrollbar-overlay;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-secondary);
}

.field-input {
  padding: 8px 10px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  color: var(--text-primary);
  font-size: 13px;
  font-family: inherit;
  outline: none;
  transition: border-color var(--transition-fast);

  &:focus {
    border-color: var(--accent-primary);
  }

  &::placeholder {
    color: var(--text-muted);
  }
}

.channel-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  transition: border-color var(--transition-fast);

  &:focus-within {
    border-color: var(--accent-primary);
  }
}

.channel-name-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.channel-name-input {
  flex: 1;
  border: none;
  background: transparent;
  padding: 8px 0;
  outline: none;
}

// ── 成员选择 ──
.member-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1;
  min-height: 0;
}

.member-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.member-title {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-secondary);
}

.member-count {
  font-size: 11px;
  color: var(--accent-primary);
  font-weight: 600;
}

.member-search-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 8px;
  color: var(--text-muted);
  background: var(--surface-glass);
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);

  &:focus-within {
    border-color: var(--accent-primary);
  }
}

.member-search-input {
  flex: 1;
  min-width: 0;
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

.search-clear {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
  }
}

.member-list {
  max-height: 240px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  padding: 4px;
  @include scrollbar-overlay;
}

.member-empty {
  padding: 20px 8px;
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
}

.member-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  cursor: pointer;
  transition: all var(--transition-fast);
  text-align: left;
  width: 100%;
  font-family: inherit;

  &:hover {
    background: var(--surface-glass-hover);
  }

  &.selected {
    background: var(--surface-glass-active);
  }
}

.member-info {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.member-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
}

.member-role {
  font-size: 10.5px;
  color: var(--text-muted);
}

.member-check {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  border: 1.5px solid var(--surface-border);
  border-radius: 50%;
  color: transparent;
  transition: all var(--transition-fast);

  &.checked {
    background: var(--accent-primary);
    border-color: var(--accent-primary);
    color: #fff;
  }
}

// ── 频道协调者 ──
.coordinator-field {
  // 与 .field 相同的纵向布局，保证 select 与其他输入框同宽
  display: flex;
  flex-direction: column;
  gap: 4px;

  .field-input {
    width: 100%;
    // 名字过长时收起态省略号截断（原生 select 不自动省略）
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

// ── 底部 ──
.modal-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 20px;
  border-top: 1px solid var(--surface-border);
  flex-shrink: 0;
}

.error-line {
  font-size: 12px;
  color: var(--error);
}

.footer-actions {
  display: flex;
  gap: 8px;
  margin-left: auto;
}

.btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  border: none;
  border-radius: var(--radius-md);
  font-size: 13px;
  font-family: inherit;
  font-weight: 500;
  cursor: pointer;
  transition: all var(--transition-fast);

  &.btn-ghost {
    background: transparent;
    color: var(--text-secondary);

    &:hover {
      background: var(--surface-glass-hover);
      color: var(--text-primary);
    }
  }

  &.btn-primary {
    background: var(--accent-primary);
    color: #fff;

    &:hover:not(:disabled) {
      background: var(--accent-primary-hover, var(--accent-primary));
    }

    &:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
  }
}

.spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.feedback-enter-active,
.feedback-leave-active {
  transition: opacity 0.2s;
}

.feedback-enter-from,
.feedback-leave-to {
  opacity: 0;
}
</style>
