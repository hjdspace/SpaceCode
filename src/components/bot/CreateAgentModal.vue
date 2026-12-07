<template>
  <div class="agent-setup-panel">
    <!-- 头部：标题 + 取消按钮 -->
    <header class="agent-setup-header">
      <div class="header-identity">
        <TeammateAvatar
          :seed="previewSeed"
          :hue="form.avatarHue"
          :color="form.avatarColor"
          :shape="form.avatarShape"
          :face="form.avatarFace"
          :size="40"
          :label="form.name || t('sidebar.botView.createAgent.avatar')"
        />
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

    <!-- 主体：双列布局（表单 + 模板建议） -->
    <div class="agent-setup-content">
      <!-- 左列：表单 -->
      <form class="agent-editor" @submit.prevent="save">
        <!-- 头像预览 -->
        <div class="avatar-preview-section">
          <TeammateAvatar
            :seed="previewSeed"
            :hue="form.avatarHue"
            :color="form.avatarColor"
            :shape="form.avatarShape"
            :face="form.avatarFace"
            :size="80"
            :label="form.name || t('sidebar.botView.createAgent.avatar')"
          />
        </div>

        <!-- 色相选择 -->
        <fieldset class="avatar-fieldset" :disabled="saving">
          <legend class="fieldset-legend">{{ t('sidebar.botView.createAgent.color') }}</legend>
          <div class="swatches">
            <button
              type="button"
              class="swatch auto-swatch"
              :class="{ active: form.avatarHue === null && !form.avatarColor }"
              :title="t('team.avatarAuto')"
              @click="resetAvatarColor"
            >
              <Sparkles :size="14" />
            </button>
            <button
              v-for="hue in TEAMMATE_AVATAR_HUES"
              :key="hue"
              type="button"
              class="swatch"
              :class="{ active: form.avatarHue === hue && !form.avatarColor }"
              :style="{ background: TEAMMATE_AVATAR_HUE_COLORS[hue] }"
              :title="t(`team.avatarHueNames.${hue}`)"
              @click="pickHue(hue)"
            />
          </div>
        </fieldset>

        <!-- 形状选择 -->
        <fieldset class="avatar-fieldset" :disabled="saving">
          <legend class="fieldset-legend">{{ t('sidebar.botView.createAgent.shape') }}</legend>
          <div class="chip-row">
            <button
              v-for="shape in TEAMMATE_AVATAR_SHAPES"
              :key="shape"
              type="button"
              class="chip"
              :class="{ active: form.avatarShape === shape }"
              @click="toggleShape(shape)"
            >
              {{ t(`team.avatarShapeNames.${shape}`) }}
            </button>
          </div>
        </fieldset>

        <!-- 表情选择 -->
        <fieldset class="avatar-fieldset" :disabled="saving">
          <legend class="fieldset-legend">{{ t('sidebar.botView.createAgent.face') }}</legend>
          <div class="chip-row">
            <button
              v-for="face in TEAMMATE_AVATAR_FACES"
              :key="face"
              type="button"
              class="chip"
              :class="{ active: form.avatarFace === face }"
              @click="toggleFace(face)"
            >
              {{ t(`team.avatarFaceNames.${face}`) }}
            </button>
          </div>
        </fieldset>

        <!-- 表单字段 -->
        <div class="form-fields">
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
            <span class="field-label">{{ t('sidebar.botView.createAgent.role') }}</span>
            <input
              v-model="form.title"
              class="field-input"
              :placeholder="t('sidebar.botView.createAgent.rolePlaceholder')"
            />
          </label>
        </div>

        <label class="field">
          <span class="field-label">{{ t('sidebar.botView.createAgent.instructions') }}</span>
          <textarea
            v-model="form.instructions"
            class="field-input field-textarea"
            rows="5"
            :placeholder="t('sidebar.botView.createAgent.instructionsPlaceholder')"
          />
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

      <!-- 右列：模板建议 -->
      <aside v-if="builtinAgents.length > 0" class="agent-suggestions">
        <h2 class="suggestions-title">{{ t('sidebar.botView.createAgent.builtinTitle') }}</h2>
        <p class="suggestions-hint">{{ t('sidebar.botView.createAgent.builtinHint') }}</p>
        <div class="suggestion-list">
          <button
            v-for="agent in builtinAgents"
            :key="agent.name"
            type="button"
            class="suggestion-card"
            @click="useTemplate(agent)"
          >
            <span class="suggestion-icon">{{ agent.avatar || '🤖' }}</span>
            <span class="suggestion-body">
              <strong class="suggestion-name">{{ isZh ? (agent.nameZh || agent.name) : agent.name }}</strong>
              <small class="suggestion-desc">{{ isZh ? (agent.descriptionZh || firstLine(agent.description)) : firstLine(agent.description) }}</small>
            </span>
          </button>
        </div>
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { X, Plus, Loader2, Sparkles } from 'lucide-vue-next'
import { api } from '@/services/electronAPI'
import { useSettingsStore } from '@/stores/settings'
import type { AgentDef } from '@/stores/agents'
import {
  TEAMMATE_TITLE_MAX_LENGTH,
  type TeamCommand,
  type TeamErrorPayload,
  type TeammateDraft,
  type TeammateSummary,
} from '@/shared/channels/team'
import {
  TEAMMATE_AVATAR_FACES,
  TEAMMATE_AVATAR_HUES,
  TEAMMATE_AVATAR_HUE_COLORS,
  TEAMMATE_AVATAR_SHAPES,
  type TeammateAvatarFace,
  type TeammateAvatarHue,
  type TeammateAvatarShape,
} from '@/shared/teammateAvatar'
import TeammateAvatar from '../team/TeammateAvatar.vue'

const emit = defineEmits<{
  close: []
  created: [teammate: TeammateSummary]
}>()

const { t, locale } = useI18n()
const settingsStore = useSettingsStore()

const saving = ref(false)
const errorText = ref('')

interface AgentFormState {
  name: string
  title: string
  instructions: string
  avatarSeed: string
  avatarHue: TeammateAvatarHue | null
  avatarColor: string | null
  avatarShape: TeammateAvatarShape | null
  avatarFace: TeammateAvatarFace | null
}

const form = reactive<AgentFormState>({
  name: '',
  title: '',
  instructions: '',
  avatarSeed: '',
  avatarHue: null,
  avatarColor: null,
  avatarShape: null,
  avatarFace: null,
})

const isZh = computed(() => String(locale.value).toLowerCase().startsWith('zh'))

const previewSeed = computed(() => form.avatarSeed || form.name.toLowerCase().replace(/[^a-z0-9:-]/g, '-') || 'new-agent')

const canSave = computed(() => form.name.trim().length > 0)

// ── 内置助手列表 ──
const builtinAgents = ref<AgentDef[]>([])

onMounted(async () => {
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

function firstLine(text: string | undefined): string {
  if (!text) return ''
  return text.split('\n')[0].trim()
}

/** 模板角色：按当前语言取描述首句，避免把英文 category 代码写进角色栏。 */
function templateRole(agent: AgentDef): string {
  const text = isZh.value ? (agent.descriptionZh || agent.description) : agent.description
  const line = (text || '').split(/[\n。.]/)[0]?.trim() || agent.category || ''
  return line.slice(0, TEAMMATE_TITLE_MAX_LENGTH)
}

function resetAvatarColor() {
  form.avatarHue = null
  form.avatarColor = null
}

function pickHue(hue: TeammateAvatarHue) {
  form.avatarHue = hue
  form.avatarColor = null
}

function toggleShape(shape: TeammateAvatarShape) {
  form.avatarShape = form.avatarShape === shape ? null : shape
}

function toggleFace(face: TeammateAvatarFace) {
  form.avatarFace = form.avatarFace === face ? null : face
}

function useTemplate(agent: AgentDef) {
  form.name = isZh.value ? (agent.nameZh || agent.name) : agent.name
  form.title = templateRole(agent)
  form.instructions = isZh.value ? (agent.descriptionZh || agent.description) : agent.description
  if (agent.avatar && agent.avatar.length <= 2) {
    // emoji avatar, keep as is
  }
}

function errorMessage(error: TeamErrorPayload): string {
  return error.known ? t(error.i18nKey, error.params) : t('team.errors.unknown')
}

function buildDraft(): TeammateDraft {
  return {
    name: form.name.trim(),
    title: form.title.trim() || undefined,
    instructions: form.instructions.trim() || undefined,
    model: settingsStore.getSonnetModel() || '',
    provider: settingsStore.provider,
    avatarSeed: form.avatarSeed.trim() || form.name.toLowerCase().replace(/[^a-z0-9:-]/g, '-'),
    avatarHue: form.avatarHue,
    avatarColor: form.avatarColor,
    avatarShape: form.avatarShape,
    avatarFace: form.avatarFace,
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
  padding: 16px 24px;
  border-bottom: 1px solid var(--surface-border);
  flex-shrink: 0;
}

.header-identity {
  display: flex;
  align-items: center;
  gap: 12px;
}

.header-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.header-text h1 {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--text-primary);
}

.header-subtitle {
  font-size: 12px;
  color: var(--text-muted);
}

.header-cancel {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
    border-color: var(--border-strong);
  }
}

// ── 主体：双列布局 ──
.agent-setup-content {
  flex: 1;
  display: flex;
  overflow: hidden;
  min-height: 0;
}

// ── 左列：表单 ──
.agent-editor {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 32px 40px;
  display: flex;
  flex-direction: column;
  gap: 24px;
  max-width: 640px;
  margin: 0 auto;
  width: 100%;
  @include scrollbar-overlay;
}

.avatar-preview-section {
  display: flex;
  justify-content: center;
  padding: 8px 0 4px;
}

// ── 头像选择区 fieldset ──
.avatar-fieldset {
  border: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.fieldset-legend {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  padding: 0;
}

.swatches {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.swatch {
  width: 26px;
  height: 26px;
  border: 2px solid transparent;
  border-radius: 50%;
  cursor: pointer;
  transition: all var(--transition-fast);
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;

  &.auto-swatch {
    background: var(--surface-glass);
    color: var(--text-muted);
  }

  &.active {
    border-color: var(--text-primary);
    transform: scale(1.15);
  }

  &:hover {
    transform: scale(1.1);
  }
}

.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  padding: 5px 12px;
  font-size: 12px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-full, 999px);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: all var(--transition-fast);
  font-family: inherit;

  &:hover {
    border-color: var(--accent-primary);
    color: var(--text-primary);
  }

  &.active {
    background: var(--accent-primary);
    border-color: var(--accent-primary);
    color: #fff;
  }
}

// ── 表单字段 ──
.form-fields {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

.field-input {
  padding: 10px 12px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  color: var(--text-primary);
  font-size: 13.5px;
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
  min-height: 100px;
  line-height: 1.6;
}

// ── 错误提示 ──
.error-line {
  margin: 0;
  font-size: 13px;
  color: var(--error);
}

// ── 操作按钮 ──
.submit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 8px;
}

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

// ── 右列：模板建议 ──
.agent-suggestions {
  flex-shrink: 0;
  width: 300px;
  border-left: 1px solid var(--surface-border);
  padding: 24px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  @include scrollbar-overlay;
}

.suggestions-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.suggestions-hint {
  margin: 0 0 12px;
  font-size: 12px;
  color: var(--text-muted);
}

.suggestion-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.suggestion-card {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  cursor: pointer;
  transition: all var(--transition-fast);
  text-align: left;
  font-family: inherit;
  width: 100%;

  &:hover {
    border-color: var(--accent-primary);
    background: var(--surface-glass-hover);
    transform: translateX(-2px);
  }
}

.suggestion-icon {
  font-size: 24px;
  line-height: 1;
  flex-shrink: 0;
}

.suggestion-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.suggestion-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.suggestion-desc {
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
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

// ── 响应式：窄屏时右列隐藏 ──
@media (max-width: 760px) {
  .agent-suggestions {
    display: none;
  }

  .agent-editor {
    padding: 24px 20px;
  }
}
</style>
