<template>
  <div class="agent-setup-panel">
    <!-- 头部：标题 + 取消按钮 -->
    <header class="agent-setup-header">
      <div class="header-identity">
        <TeammateAvatar
          v-if="form.avatarUrl || form.avatarAnimal"
          :url="form.avatarUrl || null"
          :animal="form.avatarAnimal"
          :size="40"
          animated
          :label="form.name || t('sidebar.botView.createAgent.avatar')"
        />
        <span v-else class="avatar-placeholder small" aria-hidden="true">
          <Sparkles :size="11" />
        </span>
        <div class="header-text">
          <h1>{{ t('sidebar.botView.createAgent.title') }}</h1>
          <span class="header-subtitle">{{ form.name || t('sidebar.botView.createAgent.namePlaceholder') }}</span>
        </div>
      </div>
      <button class="header-cancel" type="button" @click="$emit('close')">
        <X :size="16" />
        <span>{{ t('common.cancel') }}</span>
      </button>
    </header>

    <!-- 主体：居中表单与底部模板 -->
    <div class="agent-setup-content">
      <form class="agent-editor" @submit.prevent="save">
        <!-- 头像预览与图片上传 -->
        <div class="avatar-preview-section">
          <TeammateAvatar
            v-if="form.avatarUrl || form.avatarAnimal"
            :url="form.avatarUrl || null"
            :animal="form.avatarAnimal"
            :size="80"
            animated
            :label="form.name || t('sidebar.botView.createAgent.avatar')"
          />
          <span v-else class="avatar-placeholder" aria-hidden="true">
            <Sparkles :size="28" />
          </span>
        </div>

        <div class="avatar-image-actions">
          <button
            type="button"
            class="avatar-image-button"
            :disabled="saving || avatarImageBusy"
            data-testid="create-agent-avatar-upload"
            @click="pickAvatarImage"
          >
            <ImagePlus :size="14" aria-hidden="true" />
            <span>{{ form.avatarUrl ? t('team.avatarChangeImage') : t('team.avatarUploadImage') }}</span>
          </button>
          <button
            v-if="form.avatarUrl"
            type="button"
            class="avatar-image-button"
            :disabled="saving"
            data-testid="create-agent-avatar-remove"
            @click="clearAvatarImage"
          >
            <Trash2 :size="14" aria-hidden="true" />
            <span>{{ t('team.avatarRemoveImage') }}</span>
          </button>
        </div>
        <p v-if="form.avatarUrl" class="avatar-image-hint">{{ t('team.avatarImageHint') }}</p>

        <fieldset class="avatar-fieldset avatar-choices" :disabled="saving">
          <legend class="sr-only">{{ t('sidebar.botView.createAgent.avatar') }}</legend>
          <div class="avatar-choice-row">
            <button
              type="button"
              class="avatar-choice"
              :class="{ active: form.avatarAnimal === null }"
              :aria-label="t('team.avatarAuto')"
              :title="t('team.avatarAuto')"
              :aria-pressed="form.avatarAnimal === null"
              @click="selectAnimal(null)"
            >
              <Sparkles :size="14" />
            </button>
            <button
              v-for="animal in TEAMMATE_AVATAR_ANIMALS"
              :key="animal"
              type="button"
              class="avatar-choice"
              :class="{ active: form.avatarAnimal === animal }"
              :aria-label="t(`team.avatarAnimalNames.${animal}`)"
              :title="t(`team.avatarAnimalNames.${animal}`)"
              :aria-pressed="form.avatarAnimal === animal"
              @click="selectAnimal(animal)"
            >
              <TeammateAvatar :animal="animal" :size="30" />
            </button>
          </div>
        </fieldset>

        <label class="field">
          <span class="field-label">{{ t('sidebar.botView.createAgent.name') }}</span>
          <input
            v-model="form.name"
            class="field-input"
            :placeholder="t('sidebar.botView.createAgent.namePlaceholder')"
            data-testid="create-agent-name"
          />
        </label>

        <label class="field">
          <span class="field-label">{{ t('sidebar.botView.createAgent.purpose') }}</span>
          <textarea
            v-model="form.instructions"
            class="field-input field-textarea"
            rows="3"
            :placeholder="t('sidebar.botView.createAgent.purposePlaceholder')"
          />
        </label>

        <label class="field">
          <span class="field-label">{{ t('sidebar.botView.createAgent.model') }}</span>
          <TeamSelectField v-model="form.model" :options="modelOptions" test-id="create-agent-model" />
        </label>

        <!-- 错误提示 -->
        <Transition name="feedback">
          <p v-if="errorText" class="error-line" role="alert">{{ errorText }}</p>
        </Transition>

        <!-- 操作按钮 -->
        <div class="submit-actions">
          <button class="btn btn-ghost" type="button" :disabled="saving" @click="$emit('close')">
            {{ t('common.cancel') }}
          </button>
          <button
            class="btn btn-primary"
            type="submit"
            :disabled="saving || !canSave"
          >
            <Loader2 v-if="saving" :size="16" class="spin" />
            <Plus v-else :size="16" />
            <span>{{ saving ? t('sidebar.botView.createAgent.creating') : t('sidebar.botView.createAgent.create') }}</span>
          </button>
        </div>
      </form>

      <section v-if="builtinAgents.length > 0" class="agent-suggestions">
        <h2 class="suggestions-title">{{ t('sidebar.botView.createAgent.builtinTitle') }}</h2>
        <p class="suggestions-hint">{{ t('sidebar.botView.createAgent.builtinHint') }}</p>
        <div
          ref="suggestionListRef"
          class="suggestion-list"
          :class="{ 'is-dragging': suggestionDragStartX !== null && suggestionDragMoved }"
          @mousedown="startSuggestionDrag"
          @click.capture="suppressDraggedSuggestionClick"
        >
          <button
            v-for="agent in builtinAgents"
            :key="agent.name"
            type="button"
            class="suggestion-card"
            @click="useTemplate(agent)"
          >
            <TeammateAvatar
              class="suggestion-avatar"
              :seed="templateSeed(agent)"
              :size="42"
              animated
            />
            <span class="suggestion-body">
              <strong class="suggestion-name">{{ isZh ? (agent.nameZh || agent.name) : agent.name }}</strong>
              <small class="suggestion-desc">{{ isZh ? (agent.descriptionZh || firstLine(agent.description)) : firstLine(agent.description) }}</small>
            </span>
          </button>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { X, Plus, Loader2, Sparkles, ImagePlus, Trash2 } from 'lucide-vue-next'
import { api } from '@/services/electronAPI'
import { agentPromptBody } from '@/utils/agentPrompt'
import { useSettingsStore } from '@/stores/settings'
import { useModelSelector } from '@/composables/useModelSelector'
import type { ModelOption } from '@/composables/useModelSelector'
import type { AgentDef } from '@/stores/agents'
import {
  type TeamCommand,
  type TeamErrorPayload,
  type TeammateDraft,
  type TeammateSummary,
} from '@/shared/channels/team'
import { TEAMMATE_PERMISSION_PROFILES } from '@/shared/channels/team'
import type { PermissionMode } from '@/shared/channels/claudeCode'
import {
  TEAMMATE_AVATAR_ANIMALS,
  type TeammateAvatarAnimal,
} from '@/shared/teammateAvatar'
import TeammateAvatar from '../team/TeammateAvatar.vue'
import TeamSelectField from '../team/TeamSelectField.vue'

const emit = defineEmits<{
  close: []
  created: [teammate: TeammateSummary]
}>()

const { t, locale } = useI18n()
const settingsStore = useSettingsStore()
const { getConfiguredProviderModels, getDefaultModels } = useModelSelector()

const saving = ref(false)
const errorText = ref('')

interface AgentFormState {
  name: string
  title: string
  instructions: string
  avatarUrl: string
  avatarAnimal: TeammateAvatarAnimal | null
  model: string
  skills: string[]
  mcpServers: string[]
  permissionProfile: PermissionMode
}

const form = reactive<AgentFormState>({
  name: '',
  title: '',
  instructions: '',
  avatarUrl: '',
  avatarAnimal: null,
  model: '',
  skills: [],
  mcpServers: [],
  permissionProfile: 'default',
})

const isZh = computed(() => String(locale.value).toLowerCase().startsWith('zh'))

const canSave = computed(() => form.name.trim().length > 0)
const modelOptions = computed<ModelOption[]>(() => {
  const options = getConfiguredProviderModels()
  if (options.length > 0) return options
  const defaults = getDefaultModels()
  if (defaults.length > 0) return defaults
  const sonnet = settingsStore.getSonnetModel?.() || 'claude-sonnet-4'
  return [{ value: sonnet, label: sonnet }]
})

// ── 内置助手列表 ──
const builtinAgents = ref<AgentDef[]>([])
const suggestionListRef = ref<HTMLElement | null>(null)
const suggestionDragStartX = ref<number | null>(null)
const suggestionDragMoved = ref(false)
let suggestionDragStartScroll = 0

onMounted(async () => {
  form.model = settingsStore.getSonnetModel?.() || modelOptions.value[0]?.value || ''
  try {
    const [library, installed] = await Promise.all([
      api.agents.scanLibrary(),
      api.agents.getInstalled(),
    ])
    const seen = new Set<string>()
    builtinAgents.value = [...library.agents, ...installed.agents].filter((agent) => {
      const key = `${agent.name}::${agent.agentPath || agent.sourceDir}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }).slice(0, 12)
  } catch (err) {
    console.warn('[CreateAgentModal] Failed to load builtin agents:', err)
  }
})

function startSuggestionDrag(event: MouseEvent): void {
  if (event.button !== 0 || !suggestionListRef.value) return
  suggestionDragStartX.value = event.clientX
  suggestionDragStartScroll = suggestionListRef.value.scrollLeft
  suggestionDragMoved.value = false
  window.addEventListener('mousemove', moveSuggestionDrag)
  window.addEventListener('mouseup', endSuggestionDrag)
}

function moveSuggestionDrag(event: MouseEvent): void {
  if (suggestionDragStartX.value === null || !suggestionListRef.value) return
  const delta = event.clientX - suggestionDragStartX.value
  if (Math.abs(delta) > 4) suggestionDragMoved.value = true
  if (suggestionDragMoved.value) {
    event.preventDefault()
    suggestionListRef.value.scrollLeft = suggestionDragStartScroll - delta
  }
}

function endSuggestionDrag(): void {
  suggestionDragStartX.value = null
  window.removeEventListener('mousemove', moveSuggestionDrag)
  window.removeEventListener('mouseup', endSuggestionDrag)
  if (suggestionDragMoved.value) {
    window.setTimeout(() => { suggestionDragMoved.value = false }, 0)
  }
}

function suppressDraggedSuggestionClick(event: MouseEvent): void {
  if (!suggestionDragMoved.value) return
  event.preventDefault()
  event.stopImmediatePropagation()
  suggestionDragMoved.value = false
}

onUnmounted(endSuggestionDrag)

function firstLine(text: string | undefined): string {
  if (!text) return ''
  return text.split('\n')[0].trim()
}

const avatarImageBusy = ref(false)

/** 与设置面板同一入口：主进程弹窗选图并压成 128px data URL，图片优先于动物头像。 */
async function pickAvatarImage(): Promise<void> {
  if (saving.value || avatarImageBusy.value) return
  avatarImageBusy.value = true
  errorText.value = ''
  try {
    const result = await api.selectAvatarImage()
    if (result.canceled) return
    if (!result.dataUrl) {
      errorText.value = t('team.errors.invalidAvatarImage')
      return
    }
    form.avatarUrl = result.dataUrl
  } finally {
    avatarImageBusy.value = false
  }
}

function clearAvatarImage(): void {
  form.avatarUrl = ''
}

function selectAnimal(animal: TeammateAvatarAnimal | null) {
  form.avatarAnimal = animal
}

function useTemplate(agent: AgentDef) {
  form.name = isZh.value ? (agent.nameZh || agent.name) : agent.name
  form.instructions = agentPromptBody(agent.content)
  // 原「设置 → 个人助手团队」页的模板导入会一并带过来的字段
  form.model = agent.model || form.model
  form.skills = [...(agent.skills ?? [])]
  form.mcpServers = [...(agent.mcps ?? [])]
  form.permissionProfile = permissionForAgent(agent)
  form.title = templateTitle(agent)
}

/** 角色标签取描述首行（与原模板导入一致），上限由主进程校验。 */
function templateTitle(agent: AgentDef): string {
  const text = isZh.value ? (agent.descriptionZh || agent.description || '') : (agent.description || '')
  return (text.split(/[\n。.]/)[0]?.trim() || agent.category || '').slice(0, 200)
}

function templateSeed(agent: AgentDef): string {
  return `template:${agent.name.toLowerCase().replace(/[^a-z0-9:-]/g, '-').slice(0, 110)}`
}

/** 模板里的权限值域与队友档位一致时才采用，其余落回默认档位。 */
function permissionForAgent(agent: AgentDef): PermissionMode {
  const value = agent.permission
  return (TEAMMATE_PERMISSION_PROFILES as readonly string[]).includes(value || '')
    ? (value as PermissionMode)
    : 'default'
}

function errorMessage(error: TeamErrorPayload): string {
  return error.known ? t(error.i18nKey, error.params) : t('team.errors.unknown')
}

function buildDraft(): TeammateDraft {
  return {
    name: form.name.trim(),
    title: form.title.trim() || undefined,
    instructions: form.instructions.trim() || undefined,
    model: form.model || settingsStore.getSonnetModel?.() || '',
    provider: settingsStore.provider,
    avatarUrl: form.avatarUrl || null,
    avatarAnimal: form.avatarAnimal,
    skills: form.skills,
    mcpServers: form.mcpServers,
    permissionProfile: form.permissionProfile,
  }
}

async function save() {
  if (saving.value || !canSave.value) return
  saving.value = true
  errorText.value = ''
  try {
    const command: TeamCommand = {
      type: 'team.teammate.create',
      teammate: buildDraft(),
    }
    const result = await api.team.command(command)
    if (!result.ok) {
      errorText.value = errorMessage(result.error)
      return
    }
    emit('created', result.value as TeammateSummary)
  } catch {
    errorText.value = t('team.errors.unknown')
  } finally {
    saving.value = false
  }
}
</script>

<style scoped lang="scss">
@use '@/styles/mixins' as *;

.agent-setup-panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: var(--bg-primary);
  overflow: hidden;
}

// ── 头部 ──
.agent-setup-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 38px;
  box-sizing: border-box;
  padding: 0 18px;
  border-bottom: 1px solid var(--surface-border);
  flex-shrink: 0;
}

.header-identity {
  display: flex;
  align-items: center;
  gap: 8px;
}

.header-identity :deep(.teammate-avatar) {
  width: 20px !important;
  height: 20px !important;
}

.header-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.header-text h1 {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  color: var(--text-primary);
}

.header-subtitle { display: none; }

.header-cancel {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 9px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
    border-color: var(--border-strong);
  }
}

// ── 主体 ──
.agent-setup-content {
  flex: 1;
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  overflow-y: auto;
  min-height: 0;
  @include scrollbar-overlay;
}

// ── 表单 ──
.agent-editor {
  min-width: 0;
  width: min(420px, calc(100% - 48px));
  padding: 28px 0 22px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin: 0 auto;
}

.avatar-preview-section {
  display: flex;
  justify-content: center;
  padding: 8px 0 2px;
}

// 未选动物、未传图时的占位：与「自动」按钮同一个 Sparkles 语义
.avatar-placeholder {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 80px;
  height: 80px;
  border-radius: 50%;
  background: var(--surface-glass);
  color: var(--text-muted);
  box-shadow: inset 0 0 0 2px var(--surface-border);

  &.small {
    width: 20px;
    height: 20px;
  }
}

.avatar-image-actions {
  display: flex;
  justify-content: center;
  gap: 8px;
}

.avatar-image-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover:not(:disabled) {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
    border-color: var(--border-strong);
  }

  &:disabled {
    opacity: 0.55;
    cursor: default;
  }
}

.avatar-image-hint {
  margin: -6px 0 0;
  font-size: 12px;
  color: var(--text-muted);
  text-align: center;
}

// ── 头像选择区 fieldset ──
.avatar-fieldset {
  border: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.avatar-choice-row {
  display: flex;
  justify-content: center;
  gap: 3px;
  flex-wrap: wrap;
}

.avatar-choice {
  width: 36px;
  height: 36px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md, 8px);
  background: transparent;
  cursor: pointer;
  transition: all var(--transition-fast);
  font-family: inherit;

  &:hover {
    border-color: var(--accent-primary);
    background: var(--surface-glass-hover);
  }

  &.active {
    border-color: var(--accent-primary);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent-primary) 30%, transparent);
  }
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
}

.field-input {
  padding: 9px 11px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  color: var(--text-primary);
  font-size: 14px;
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

.field-textarea {
  resize: vertical;
  min-height: 70px;
  line-height: 1.6;
}

.submit-actions {
  display: flex;
  justify-content: center;
  gap: 10px;
  padding-top: 4px;
}

.btn-primary { min-width: 132px; justify-content: center; }

.agent-suggestions {
  min-width: 0;
  padding: 0 20px 18px;
}

.suggestions-title {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.suggestions-hint {
  margin: 0 0 10px;
  font-size: 12px;
  color: var(--text-muted);
}

.suggestion-list {
  display: flex;
  gap: 10px;
  overflow-x: auto;
  padding: 1px 1px 6px;
  @include scrollbar-hidden;
  cursor: grab;
  user-select: none;

  &.is-dragging {
    cursor: grabbing;
  }
}

.suggestion-card {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 256px;
  min-width: 256px;
  height: 96px;
  box-sizing: border-box;
  padding: 14px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-lg, 12px);
  background: transparent;
  cursor: pointer;
  transition: all var(--transition-fast);
  text-align: left;
  font-family: inherit;

  &:hover {
    border-color: var(--border-strong, var(--accent-primary));
    background: var(--surface-glass-hover);
  }
}

.suggestion-avatar { flex-shrink: 0; }

.suggestion-body {
  display: grid;
  min-width: 0;
  gap: 3px;
}

.suggestion-name {
  overflow: hidden;
  color: var(--text-primary);
  font-size: 14px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.suggestion-desc {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.45;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

// ── 错误提示 ──
.error-line {
  margin: 0;
  font-size: 13px;
  color: var(--error);
}

// ── 操作按钮 ──
.btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 20px;
  border: none;
  border-radius: var(--radius-md);
  font-size: 13.5px;
  font-family: inherit;
  font-weight: 500;
  cursor: pointer;
  transition: all var(--transition-fast);

  &.btn-ghost {
    background: transparent;
    color: var(--text-secondary);

    &:hover:not(:disabled) {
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

// ── 动画 ──
.feedback-enter-active,
.feedback-leave-active {
  transition: opacity 0.2s;
}

.feedback-enter-from,
.feedback-leave-to {
  opacity: 0;
}

// ── 响应式 ──
@media (max-width: 760px) {
  .agent-editor {
    width: min(400px, calc(100% - 32px));
    padding-block: 22px 18px;
  }

  .suggestion-card { width: min(256px, calc(100vw - 64px)); min-width: min(256px, calc(100vw - 64px)); }
}
</style>
