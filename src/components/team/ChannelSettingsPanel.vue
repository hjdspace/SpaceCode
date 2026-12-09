<template>
  <div class="entity-settings-panel">
    <header class="settings-header">
      <span class="settings-title">{{ t('team.channelSettingsTitle') }}</span>
      <button
        type="button"
        class="header-close"
        :aria-label="t('common.close')"
        @click="appStore.closeInfoTab(tabId)"
      >
        <X :size="15" />
      </button>
    </header>

    <div v-if="!item" class="settings-empty">{{ t('team.settingsMissing') }}</div>

    <div v-else class="settings-content">
      <div class="avatar-block">
        <ChannelAvatar :members="item.members" :size="62" :max-avatars="3" layout="cluster" />
        <button
          type="button"
          class="avatar-edit"
          :aria-label="t('team.editMembers')"
          :title="t('team.editMembers')"
          @click="membersOpen = !membersOpen"
        >
          <Pencil :size="12" />
        </button>
      </div>

      <label class="field">
        <span class="field-label">{{ t('team.settingsNameLabel') }}</span>
        <input
          v-model="form.name"
          class="field-input"
          :placeholder="t('sidebar.botView.createChannel.namePlaceholder')"
          @blur="saveName"
          @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
        />
      </label>

      <label class="field">
        <span class="field-label">{{ t('team.settingsTitleLabel') }}</span>
        <input
          v-model="form.purpose"
          class="field-input"
          :placeholder="t('sidebar.botView.createChannel.purposePlaceholder')"
          @blur="savePurpose"
        />
      </label>

      <label class="field">
        <span class="field-label">{{ t('team.channelInstructions') }}</span>
        <textarea
          v-model="form.instructions"
          class="field-input field-textarea"
          rows="4"
          :placeholder="t('team.channelInstructionsPlaceholder')"
          @blur="saveInstructions"
        />
      </label>

      <div class="settings-group-label">{{ t('team.channelMembers') }}</div>
      <div class="settings-rows">
        <div
          v-for="member in agentMembers"
          :key="member.id"
          class="member-row"
        >
          <TeammateAvatar
            :seed="member.avatarSeed"
            :hue="member.avatarHue"
            :color="member.avatarColor"
            :url="member.avatarUrl"
            :shape="member.avatarShape"
            :face="member.avatarFace"
            :size="28"
            :label="member.name"
          />
          <span class="member-name" dir="auto">{{ member.name }}</span>
          <button
            type="button"
            class="member-remove"
            :aria-label="t('team.channelRemoveMember')"
            :title="t('team.channelRemoveMember')"
            @click="removeMember(member.id)"
          >
            <X :size="13" />
          </button>
        </div>
        <div v-if="membersOpen || agentMembers.length === 0" class="member-add">
          <TeamSelectField
            :model-value="addMemberId"
            :options="addMemberOptions"
            :placeholder="t('team.channelAddMember')"
            @update:model-value="addMember"
          />
        </div>
      </div>

      <div class="settings-group-label">{{ t('team.channelCoordinator') }}</div>
      <div class="settings-rows">
        <div class="settings-row">
          <UserRoundCheck :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.channelCoordinatorShort') }}</span>
          <div class="row-control">
            <TeamSelectField
              :model-value="form.coordinatorId ?? ''"
              :options="coordinatorOptions"
              :placeholder="t('team.channelCoordinatorNone')"
              @update:model-value="setCoordinator"
            />
          </div>
        </div>
      </div>

      <div class="settings-group-label">{{ t('team.channelDirectories') }}</div>
      <div class="settings-rows">
        <div
          v-for="dir in form.directories"
          :key="dir"
          class="directory-row"
        >
          <Folder :size="14" class="dir-icon" aria-hidden="true" />
          <span class="dir-path" :title="dir" dir="auto">{{ dir }}</span>
          <button
            type="button"
            class="member-remove"
            :aria-label="t('team.channelRemoveDirectory')"
            @click="removeDirectory(dir)"
          >
            <X :size="13" />
          </button>
        </div>
        <div class="directory-actions">
          <div v-if="form.directories.length === 0" class="dir-empty">
            {{ t('team.channelNoDirectories') }}
          </div>
          <button type="button" class="dir-add" @click="addDirectory">
            <Plus :size="13" />
            <span>{{ t('team.channelAddDirectory') }}</span>
          </button>
        </div>
      </div>

      <p v-if="errorText" class="settings-error" role="alert">{{ errorText }}</p>
      <p v-else-if="saveState === 'saving'" class="settings-status">{{ t('team.saving') }}</p>
      <p v-else-if="saveState === 'saved'" class="settings-status">{{ t('team.saved') }}</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Folder, Pencil, Plus, UserRoundCheck, X } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
import { useChannelStore } from '@/stores/channel'
import { useTeamStore } from '@/stores/team'
import { api } from '@/services/electronAPI'
import type { ChannelPatch, ChannelSidebarItem, TeammateSummary } from '@/shared/channels/team'
import ChannelAvatar from './ChannelAvatar.vue'
import TeammateAvatar from './TeammateAvatar.vue'
import TeamSelectField, { type TeamSelectOption } from './TeamSelectField.vue'

const props = defineProps<{ channelId: string }>()

const { t } = useI18n()
const appStore = useAppStore()
const channelStore = useChannelStore()
const teamStore = useTeamStore()

const tabId = `team-channel-settings:${props.channelId}`
const item = computed<ChannelSidebarItem | undefined>(() => channelStore.channelById(props.channelId))

const form = reactive({
  name: '',
  purpose: '',
  instructions: '',
  coordinatorId: null as string | null,
  directories: [] as string[],
})

const membersOpen = ref(false)
const addMemberId = ref('')
const saveState = ref<'idle' | 'saving' | 'saved'>('idle')
const errorText = ref('')
let savedTimer: ReturnType<typeof setTimeout> | null = null
let initializedFor: string | null = null

function syncFrom(value: ChannelSidebarItem): void {
  form.name = value.channel.name
  form.purpose = value.channel.purpose
  form.instructions = value.channel.instructions ?? ''
  form.coordinatorId = value.channel.coordinatorId ?? null
  form.directories = [...value.channel.directories]
}

watch(
  item,
  (value) => {
    if (!value) return
    if (initializedFor === value.channel.id) return
    initializedFor = value.channel.id
    syncFrom(value)
  },
  { immediate: true },
)

const agentMembers = computed(() =>
  (item.value?.members ?? [])
    .filter((member) => member.role === 'agent')
    .map((member) => teamStore.teammateById(member.memberId))
    .filter((teammate): teammate is TeammateSummary => !!teammate),
)

const addMemberOptions = computed<TeamSelectOption[]>(() => {
  const existing = new Set(agentMembers.value.map((member) => member.id))
  return teamStore.teammates
    .filter((teammate) => teammate.archivedAt === null && !existing.has(teammate.id))
    .map((teammate) => ({ value: teammate.id, label: teammate.name }))
})

const coordinatorOptions = computed<TeamSelectOption[]>(() => [
  { value: '', label: t('team.channelCoordinatorNone') },
  ...agentMembers.value.map((member) => ({ value: member.id, label: member.name })),
])

async function savePatch(patch: ChannelPatch): Promise<void> {
  errorText.value = ''
  saveState.value = 'saving'
  const error = await channelStore.updateChannel(props.channelId, patch)
  if (error) {
    errorText.value = error.known ? t(error.i18nKey, error.params) : t('team.errors.unknown')
    saveState.value = 'idle'
    return
  }
  saveState.value = 'saved'
  if (savedTimer) clearTimeout(savedTimer)
  savedTimer = setTimeout(() => {
    if (saveState.value === 'saved') saveState.value = 'idle'
  }, 2000)
}

function saveName(): void {
  const channel = item.value?.channel
  if (!channel) return
  const name = form.name.trim()
  if (!name) {
    form.name = channel.name
    errorText.value = t('team.errors.invalidChannelName')
    return
  }
  if (name === channel.name) return
  form.name = name
  void savePatch({ name })
}

function savePurpose(): void {
  const channel = item.value?.channel
  if (!channel || form.purpose === channel.purpose) return
  void savePatch({ purpose: form.purpose })
}

function saveInstructions(): void {
  const channel = item.value?.channel
  if (!channel || form.instructions === (channel.instructions ?? '')) return
  void savePatch({ instructions: form.instructions })
}

function setCoordinator(value: string): void {
  const channel = item.value?.channel
  const next = value === '' ? null : value
  if (!channel || next === (channel.coordinatorId ?? null)) return
  form.coordinatorId = next
  void savePatch({ coordinatorId: next })
}

async function addMember(memberId: string): Promise<void> {
  if (!memberId) return
  await channelStore.addMember(props.channelId, memberId)
  addMemberId.value = ''
}

async function removeMember(memberId: string): Promise<void> {
  await channelStore.removeMember(props.channelId, memberId)
  if (form.coordinatorId === memberId) {
    form.coordinatorId = null
    void savePatch({ coordinatorId: null })
  }
}

async function addDirectory(): Promise<void> {
  const result = await api.selectFolder()
  if (result.canceled || result.filePaths.length === 0) return
  const path = result.filePaths[0]
  const next = [...form.directories, path]
  form.directories = next
  void savePatch({ directories: next })
}

function removeDirectory(path: string): void {
  const next = form.directories.filter((entry) => entry !== path)
  form.directories = next
  void savePatch({ directories: next })
}
</script>

<style scoped lang="scss">
.entity-settings-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  // 作为 InfoPanel 停靠/全屏时的内容：沿用面板自身的白色表面，不再叠一层灰底
  background: var(--shell-panel);
}

.settings-header {
  display: grid;
  grid-template-columns: 32px 1fr 32px;
  align-items: center;
  height: 39px;
  flex-shrink: 0;
  padding: 0 8px;
  border-bottom: 1px solid var(--surface-border);
}

.settings-title {
  grid-column: 2;
  text-align: center;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.header-close {
  grid-column: 3;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.settings-content {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  @include scrollbar-overlay;
  padding: 24px 15px 28px;
}

.settings-empty {
  padding: 32px 20px;
  color: var(--text-muted);
  font-size: 13px;
}

.avatar-block {
  position: relative;
  width: 72px;
  height: 62px;
  margin: 8px auto 16px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.avatar-edit {
  position: absolute;
  right: -4px;
  bottom: -4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 3px solid var(--bg-primary);
  border-radius: 50%;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  cursor: pointer;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.18);

  &:hover {
    color: var(--text-primary);
  }
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 17px;
}

.field-label {
  margin: 0 0 6px 8px;
  font-size: var(--text-md);
  font-weight: 400;
  color: var(--text-secondary);
}

.field-input {
  width: 100%;
  min-height: 38px;
  padding: 10px 11px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-family: inherit;
  font-size: var(--text-base);
  line-height: 19px;
  outline: none;
  transition: border-color var(--transition-fast);

  &:focus {
    border-color: var(--accent-primary);
  }

  &::placeholder {
    color: var(--text-muted);
  }
}

.field-textarea {
  min-height: 100px;
  resize: vertical;
  line-height: 1.5;
}

.settings-group-label {
  margin: 4px 0 4px 4px;
  font-size: var(--text-sm);
  font-weight: var(--font-weight-medium);
  color: var(--text-muted);
}

.settings-rows {
  margin: 0 0 22px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  overflow: hidden;
}

.settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 9px;
  min-height: 42px;
  padding: 6px 12px;

  & + & {
    border-top: 1px solid color-mix(in srgb, var(--surface-border) 60%, transparent);
  }
}

.row-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.row-label {
  flex-shrink: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
}

.row-control {
  flex: 1;
  min-width: 0;
  max-width: 210px;
  display: flex;
  justify-content: flex-end;
  margin-left: auto;
}

.member-row,
.directory-row {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 42px;
  padding: 6px 12px;

  & + & {
    border-top: 1px solid color-mix(in srgb, var(--surface-border) 60%, transparent);
  }
}

.member-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-md);
  color: var(--text-primary);
}

.member-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.member-add {
  padding: 6px 12px;
}

.member-row + .member-add {
  border-top: 1px solid color-mix(in srgb, var(--surface-border) 60%, transparent);
}

.dir-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.dir-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm-plus);
  color: var(--text-secondary);
}

.dir-empty {
  flex: 1;
  min-width: 0;
  padding: 10px 12px;
  font-size: var(--text-sm-plus);
  color: var(--text-muted);
}

.directory-actions {
  display: flex;
  align-items: center;
  min-width: 0;
}

.directory-row + .directory-actions {
  border-top: 1px solid color-mix(in srgb, var(--surface-border) 60%, transparent);
}

.dir-add {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  margin: 6px 12px 6px 0;
  padding: 5px 9px;
  border: 1px dashed var(--surface-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: var(--text-sm-plus);
  cursor: pointer;

  &:hover {
    border-color: var(--accent-primary);
    color: var(--text-primary);
  }
}

.settings-error {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--error);
}

.settings-status {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--text-muted);
}
</style>
