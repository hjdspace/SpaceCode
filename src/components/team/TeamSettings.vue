<template>
  <div class="team-settings">
    <header class="page-header">
      <div>
        <h1>{{ t('team.settingsTitle') }}</h1>
        <p>{{ t('team.settingsSubtitle') }}</p>
      </div>
      <div class="header-actions">
        <button class="btn btn-ghost" type="button" @click="startNew">
          <Plus :size="16" />
          <span>{{ t('team.newTeammate') }}</span>
        </button>
        <button class="btn btn-ghost" type="button" @click="toggleImport">
          <Upload :size="16" />
          <span>{{ t('team.importTemplate') }}</span>
        </button>
      </div>
    </header>

    <div v-if="showImport" class="import-panel">
      <div class="field">
        <span class="field-label">{{ t('team.templatePick') }}</span>
        <TeamSelectField
          v-model="templateKey"
          :options="templateSelectOptions"
          :placeholder="t('team.templatePick')"
          test-id="template-picker"
        />
      </div>
      <p v-if="templateOptions.length === 0 && !loadingTemplates" class="hint">
        {{ t('team.templateEmpty') }}
      </p>
      <div class="import-actions">
        <button class="btn btn-primary" type="button" :disabled="!templateKey || importing" @click="importSelected">
          {{ t('team.importTemplate') }}
        </button>
        <button class="btn btn-ghost" type="button" @click="showImport = false">
          {{ t('common.cancel') }}
        </button>
      </div>
    </div>

    <p v-if="errorText" class="error-line">{{ errorText }}</p>
    <p v-else-if="notice" class="notice-line">{{ notice }}</p>

    <div class="team-grid">
      <aside class="team-list">
        <div class="list-title">{{ t('team.listTitle') }}</div>
        <p v-if="!loading && teammates.length === 0" class="list-empty">{{ t('team.listEmpty') }}</p>
        <button
          v-for="teammate in teammates"
          :key="teammate.id"
          type="button"
          class="teammate-item"
          :data-testid="`teammate-item-${teammate.id}`"
          :class="{ active: teammate.id === selectedId }"
          @click="select(teammate)"
        >
          <TeammateAvatar
            :seed="teammate.avatarSeed"
            :hue="teammate.avatarHue"
            :color="teammate.avatarColor"
            :url="teammate.avatarUrl"
            :size="30"
            :label="teammate.name"
          />
          <span class="teammate-meta">
            <span class="teammate-name">{{ teammate.name }}</span>
            <span v-if="teammate.title" class="teammate-title">{{ teammate.title }}</span>
          </span>
        </button>
      </aside>

      <section class="team-form">
        <div class="form-heading">
          {{ selectedId ? t('team.formEditTitle') : t('team.formNewTitle') }}
        </div>

        <div class="avatar-block">
          <div class="avatar-preview">
            <TeammateAvatar
              :seed="previewSeed"
              :hue="form.avatarHue"
              :color="form.avatarColor"
              :url="form.avatarUrl || null"
              :shape="form.avatarShape"
              :face="form.avatarFace"
              :size="72"
              :label="form.name || t('team.avatar')"
            />
          </div>
          <div class="avatar-controls">
            <div class="avatar-fields">
              <label class="field">
                <span class="field-label">{{ t('team.avatarSeed') }}</span>
                <input v-model="form.avatarSeed" class="field-input" spellcheck="false" />
              </label>
              <label class="field">
                <span class="field-label">{{ t('team.avatarUrl') }}</span>
                <input v-model="form.avatarUrl" class="field-input" spellcheck="false" />
              </label>
            </div>
            <div class="avatar-fields">
              <div class="field">
                <span class="field-label">{{ t('team.avatarShape') }}</span>
                <TeamSelectField
                  v-model="avatarShapeModel"
                  :options="avatarShapeOptions"
                  test-id="avatar-shape"
                />
              </div>
              <div class="field">
                <span class="field-label">{{ t('team.avatarFace') }}</span>
                <TeamSelectField
                  v-model="avatarFaceModel"
                  :options="avatarFaceOptions"
                  test-id="avatar-face"
                />
              </div>
            </div>
            <div class="swatches">
              <button
                type="button"
                class="swatch auto-swatch"
                :class="{ active: form.avatarHue === null && !form.avatarColor }"
                :title="t('team.avatarAuto')"
                @click="resetAvatarColor"
              >
                {{ t('team.avatarAuto') }}
              </button>
              <button
                v-for="hue in TEAMMATE_AVATAR_HUES"
                :key="hue"
                type="button"
                class="swatch"
                :class="{ active: form.avatarHue === hue && !form.avatarColor }"
                :style="{ background: TEAMMATE_AVATAR_HUE_COLORS[hue] }"
                :title="t(`team.avatarHueNames.${hue}`)"
                :aria-label="t(`team.avatarHueNames.${hue}`)"
                @click="pickHue(hue)"
              />
            </div>
          </div>
        </div>

        <div class="form-grid">
          <label class="field">
            <span class="field-label">{{ t('team.name') }}</span>
            <input v-model="form.name" data-testid="teammate-name" class="field-input" :placeholder="t('team.namePlaceholder')" />
          </label>
          <label class="field">
            <span class="field-label">{{ t('team.title') }}</span>
            <input v-model="form.title" class="field-input" :placeholder="t('team.titlePlaceholder')" />
          </label>
          <label class="field">
            <span class="field-label">{{ t('team.provider') }}</span>
            <input v-model="form.provider" class="field-input" spellcheck="false" />
          </label>
          <div class="field">
            <span class="field-label">{{ t('team.model') }}</span>
            <TeamSelectField
              v-model="form.model"
              :options="modelOptions"
              :placeholder="t('team.modelEmpty')"
              test-id="teammate-model"
            />
          </div>
          <div class="field">
            <span class="field-label">{{ t('team.reasoningEffort') }}</span>
            <TeamSelectField v-model="form.reasoningEffort" :options="effortOptions" test-id="teammate-effort" />
          </div>
          <div class="field">
            <span class="field-label">{{ t('team.permissionProfile') }}</span>
            <TeamSelectField v-model="form.permissionProfile" :options="permissionOptions" test-id="teammate-permission" />
          </div>
        </div>

        <label class="field">
          <span class="field-label">{{ t('team.instructions') }}</span>
          <textarea
            v-model="form.instructions"
            class="field-input field-textarea"
            rows="7"
            :placeholder="t('team.instructionsPlaceholder')"
          />
        </label>

        <div class="form-grid">
          <label class="field">
            <span class="field-label">{{ t('team.skills') }}</span>
            <input v-model="form.skillsText" class="field-input" :placeholder="t('team.skillsPlaceholder')" />
          </label>
          <label class="field">
            <span class="field-label">{{ t('team.mcpServers') }}</span>
            <input
              v-model="form.mcpText"
              class="field-input"
              :placeholder="t('team.mcpServersPlaceholder')"
            />
          </label>
        </div>

        <div class="field">
          <span class="field-label">{{ t('team.directoryBindings') }}</span>
          <p v-if="form.directoryBindings.length === 0" class="hint">{{ t('team.directoryNone') }}</p>
          <div v-for="dir in form.directoryBindings" :key="dir" class="directory-row">
            <span class="directory-path" :title="dir">{{ dir }}</span>
            <button class="icon-btn" type="button" @click="removeDirectory(dir)">
              <X :size="14" />
            </button>
          </div>
          <button class="btn btn-ghost add-directory" type="button" @click="addDirectory">
            <FolderPlus :size="15" />
            <span>{{ t('team.addDirectory') }}</span>
          </button>
        </div>

        <footer class="form-footer">
          <span class="hint">{{ t('team.requiredHint') }}</span>
          <button data-testid="teammate-save" class="btn btn-primary" type="button" :disabled="saving" @click="save">
            {{ saving ? t('team.saving') : t('team.save') }}
          </button>
        </footer>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { FolderPlus, Plus, Upload, X } from 'lucide-vue-next'
import { api } from '@/services/electronAPI'
import { useSettingsStore } from '@/stores/settings'
import type { AgentDef } from '@/stores/agents'
import { useModelSelector, type ModelOption } from '@/composables/useModelSelector'
import { EFFORT_LEVELS, type EffortLevel } from '@/shared/effort'
import type { PermissionMode } from '@/shared/channels/claudeCode'
import {
  TEAMMATE_PERMISSION_PROFILES,
  TEAMMATE_TITLE_MAX_LENGTH,
  type TeamCommand,
  type TeamErrorPayload,
  type TeamState,
  type TeammateDraft,
  type TeammateSummary,
  type TeammateTemplateDraft,
  type TeammateTemplateSource,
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
import TeammateAvatar from './TeammateAvatar.vue'
import TeamSelectField, { type TeamSelectOption } from './TeamSelectField.vue'

interface FormState {
  name: string
  title: string
  provider: string
  model: string
  reasoningEffort: EffortLevel
  instructions: string
  skillsText: string
  mcpText: string
  directoryBindings: string[]
  permissionProfile: PermissionMode
  avatarSeed: string
  avatarHue: TeammateAvatarHue | null
  avatarColor: string | null
  avatarUrl: string
  avatarShape: TeammateAvatarShape | null
  avatarFace: TeammateAvatarFace | null
}

interface TemplateOption {
  key: string
  source: TeammateTemplateSource
  agent: AgentDef
}

const { t } = useI18n()
const settingsStore = useSettingsStore()
const { getConfiguredProviderModels } = useModelSelector()

const teammates = ref<TeammateSummary[]>([])
const selectedId = ref<string | null>(null)
const selectedTeamId = ref<string | null>(null)
const loading = ref(true)
const saving = ref(false)
const notice = ref('')
const errorText = ref('')

const showImport = ref(false)
const templates = ref<AgentDef[]>([])
const loadingTemplates = ref(false)
const templateKey = ref('')
const importing = ref(false)

const form = reactive<FormState>(emptyForm())

const previewSeed = computed(() => form.avatarSeed.trim() || 'teammate:preview')

/** select 用空字符串表示「按种子自动」，落库前归一成 null。 */
const avatarShapeModel = computed<string>({
  get: () => form.avatarShape ?? '',
  set: (value) => { form.avatarShape = value === '' ? null : (value as TeammateAvatarShape) },
})
const avatarFaceModel = computed<string>({
  get: () => form.avatarFace ?? '',
  set: (value) => { form.avatarFace = value === '' ? null : (value as TeammateAvatarFace) },
})

/** 模型页当前供应商配置的 haiku/sonnet/opus 槽位模型，外加表单已有值兜底。 */
const modelOptions = computed<ModelOption[]>(() => {
  const options = [...getConfiguredProviderModels()]
  if (form.model && !options.some((option) => option.value === form.model)) {
    options.unshift({ label: form.model, value: form.model })
  }
  return options
})

const templateOptions = computed<TemplateOption[]>(() => {
  const options: TemplateOption[] = []
  for (const agent of templates.value) {
    const source = agent.mode === 'work' ? 'work-assistant' : 'chat-agent'
    options.push({ key: `${source}:${agent.agentPath || agent.name}`, source, agent })
  }
  return options
})
const chatAgentOptions = computed(() => templateOptions.value.filter((option) => option.source === 'chat-agent'))
const workAssistantOptions = computed(() =>
  templateOptions.value.filter((option) => option.source === 'work-assistant'),
)

const templateSelectOptions = computed<TeamSelectOption[]>(() => [
  ...chatAgentOptions.value.map((option) => ({
    value: option.key,
    label: option.agent.name,
    section: t('team.templateChatAgent'),
  })),
  ...workAssistantOptions.value.map((option) => ({
    value: option.key,
    label: option.agent.name,
    section: t('team.templateWorkAssistant'),
  })),
])

const avatarShapeOptions = computed<TeamSelectOption[]>(() => [
  { value: '', label: t('team.avatarShapeAuto') },
  ...TEAMMATE_AVATAR_SHAPES.map((shape) => ({
    value: shape,
    label: t(`team.avatarShapeNames.${shape}`),
  })),
])

const avatarFaceOptions = computed<TeamSelectOption[]>(() => [
  { value: '', label: t('team.avatarFaceAuto') },
  ...TEAMMATE_AVATAR_FACES.map((face) => ({
    value: face,
    label: t(`team.avatarFaceNames.${face}`),
  })),
])

const effortOptions = computed<TeamSelectOption[]>(() =>
  EFFORT_LEVELS.map((level) => ({ value: level, label: level })),
)

const permissionOptions = computed<TeamSelectOption[]>(() =>
  TEAMMATE_PERMISSION_PROFILES.map((mode) => ({
    value: mode,
    label: t(`permission.modeSelector.${mode}`),
  })),
)

let unsubscribe: (() => void) | null = null

onMounted(() => {
  unsubscribe = api.team.onProjection((event) => applyState(event))
  void load()
})

onUnmounted(() => {
  unsubscribe?.()
  unsubscribe = null
})

function emptyForm(): FormState {
  const model = settingsStore.getSonnetModel() || ''
  return {
    name: '',
    title: '',
    provider: settingsStore.provider,
    model,
    reasoningEffort: settingsStore.effortLevel,
    instructions: '',
    skillsText: '',
    mcpText: '',
    directoryBindings: [],
    permissionProfile: 'default',
    avatarSeed: '',
    avatarHue: null,
    avatarColor: null,
    avatarUrl: '',
    avatarShape: null,
    avatarFace: null,
  }
}

function applyState(state: TeamState): void {
  teammates.value = state.teammates
  if (selectedId.value && !state.teammates.some((teammate) => teammate.id === selectedId.value)) {
    selectedId.value = null
    selectedTeamId.value = null
    Object.assign(form, emptyForm())
  }
}

async function load(): Promise<void> {
  loading.value = true
  try {
    const result = await api.team.state()
    if (result.ok) applyState(result.value)
    else errorText.value = errorMessage(result.error)
  } finally {
    loading.value = false
  }
}

function errorMessage(error: TeamErrorPayload): string {
  return error.known ? t(error.i18nKey, error.params) : t('team.errors.unknown')
}

function select(teammate: TeammateSummary): void {
  selectedId.value = teammate.id
  selectedTeamId.value = teammate.teamId
  errorText.value = ''
  notice.value = ''
  Object.assign(form, {
    name: teammate.name,
    title: teammate.title,
    provider: teammate.provider,
    model: teammate.model,
    reasoningEffort: teammate.reasoningEffort,
    instructions: teammate.instructions,
    skillsText: teammate.skills.join(', '),
    mcpText: teammate.mcpServers.join(', '),
    directoryBindings: [...teammate.directoryBindings],
    permissionProfile: teammate.permissionProfile,
    avatarSeed: teammate.avatarSeed,
    avatarHue: teammate.avatarHue,
    avatarColor: teammate.avatarColor,
    avatarUrl: teammate.avatarUrl || '',
    avatarShape: teammate.avatarShape,
    avatarFace: teammate.avatarFace,
  })
}

function startNew(): void {
  selectedId.value = null
  selectedTeamId.value = null
  errorText.value = ''
  notice.value = ''
  Object.assign(form, emptyForm())
}

function resetAvatarColor(): void {
  form.avatarHue = null
  form.avatarColor = null
}

function pickHue(hue: TeammateAvatarHue): void {
  form.avatarHue = hue
  form.avatarColor = null
}

async function addDirectory(): Promise<void> {
  const result = await api.selectFolder()
  if (result.canceled || result.filePaths.length === 0) return
  const path = result.filePaths[0]
  if (!form.directoryBindings.includes(path)) form.directoryBindings.push(path)
}

function removeDirectory(path: string): void {
  form.directoryBindings = form.directoryBindings.filter((entry) => entry !== path)
}

function splitList(value: string): string[] {
  return value
    .split(/[,，]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function buildDraft(): TeammateDraft {
  return {
    name: form.name,
    title: form.title,
    provider: form.provider,
    model: form.model,
    reasoningEffort: form.reasoningEffort,
    instructions: form.instructions,
    skills: splitList(form.skillsText),
    mcpServers: splitList(form.mcpText),
    directoryBindings: [...form.directoryBindings],
    permissionProfile: form.permissionProfile,
    avatarSeed: form.avatarSeed.trim(),
    avatarHue: form.avatarHue,
    avatarColor: form.avatarColor,
    avatarUrl: form.avatarUrl.trim() || null,
    avatarShape: form.avatarShape,
    avatarFace: form.avatarFace,
  }
}

async function save(): Promise<void> {
  if (saving.value) return
  saving.value = true
  errorText.value = ''
  notice.value = ''
  try {
    const draft = buildDraft()
    const command: TeamCommand = selectedId.value
      ? {
          type: 'team.teammate.update',
          teamId: selectedTeamId.value ?? undefined,
          teammateId: selectedId.value,
          patch: draft,
        }
      : { type: 'team.teammate.create', teammate: draft }
    const result = await api.team.command(command)
    if (!result.ok) {
      errorText.value = errorMessage(result.error)
      return
    }
    const saved = result.value as TeammateSummary
    select(saved)
    await load()
    notice.value = t('team.saved')
  } finally {
    saving.value = false
  }
}

async function toggleImport(): Promise<void> {
  showImport.value = !showImport.value
  if (!showImport.value || templates.value.length > 0 || loadingTemplates.value) return
  loadingTemplates.value = true
  try {
    const [library, installed] = await Promise.all([
      api.agents.scanLibrary(),
      api.agents.getInstalled(),
    ])
    const seen = new Set<string>()
    templates.value = [...library.agents, ...installed.agents].filter((agent) => {
      const key = `${agent.name}::${agent.agentPath || agent.sourceDir}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  } finally {
    loadingTemplates.value = false
  }
}

function stripFrontMatter(content: string): string {
  if (!content.startsWith('---')) return content
  const end = content.indexOf('\n---', 3)
  if (end === -1) return content
  return content.slice(end + 4).trim()
}

function seedForAgent(agent: AgentDef, source: TeammateTemplateSource): string {
  const slug = agent.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const prefix = source === 'work-assistant' ? 'work' : 'chat'
  return `${prefix}:${slug || 'template'}`.slice(0, 128)
}

function permissionForAgent(agent: AgentDef): PermissionMode {
  const value = agent.permission
  return (TEAMMATE_PERMISSION_PROFILES as readonly string[]).includes(value || '')
    ? (value as PermissionMode)
    : 'default'
}

function templateTitle(agent: AgentDef): string {
  const text = agent.descriptionZh || agent.description || ''
  const firstLine = text.split(/[\n。.]/)[0]?.trim() || agent.category || ''
  return firstLine.slice(0, TEAMMATE_TITLE_MAX_LENGTH)
}

async function importSelected(): Promise<void> {
  const option = templateOptions.value.find((entry) => entry.key === templateKey.value)
  if (!option) return
  importing.value = true
  errorText.value = ''
  notice.value = ''
  try {
    const template: TeammateTemplateDraft = {
      source: option.source,
      name: option.agent.name,
      title: templateTitle(option.agent),
      instructions: stripFrontMatter(option.agent.content || option.agent.description || ''),
      provider: settingsStore.provider,
      model: option.agent.model || settingsStore.getSonnetModel() || '',
      reasoningEffort: settingsStore.effortLevel,
      skills: option.agent.skills || [],
      mcpServers: option.agent.mcps || [],
      permissionProfile: permissionForAgent(option.agent),
      avatarSeed: seedForAgent(option.agent, option.source),
      avatarHue: null,
      avatarColor: null,
    }
    const result = await api.team.command({ type: 'team.teammate.import', template })
    if (!result.ok) {
      errorText.value = errorMessage(result.error)
      return
    }
    const imported = result.value as TeammateSummary
    showImport.value = false
    templateKey.value = ''
    select(imported)
    await load()
    notice.value = t('team.templateImported', { name: imported.name })
  } finally {
    importing.value = false
  }
}
</script>

<style scoped lang="scss">
.team-settings {
  max-width: 1120px;
}

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 24px;

  h1 {
    margin: 0 0 6px;
    font-size: 22px;
    color: var(--text-primary);
  }

  p {
    margin: 0;
    max-width: 640px;
    color: var(--text-muted);
    font-size: 13px;
    line-height: 1.6;
  }
}

.header-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.import-panel {
  margin-bottom: 20px;
  padding: 16px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
}

.import-actions {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}

.team-grid {
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}

.team-list {
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  padding: 12px;
  min-height: 220px;
}

.list-title {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-muted);
  padding: 4px 8px 10px;
}

.list-empty {
  margin: 0;
  padding: 12px 8px;
  color: var(--text-muted);
  font-size: 13px;
  line-height: 1.6;
}

.teammate-item {
  @include reset-button;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px;
  border-radius: var(--radius-sm);
  color: var(--text-primary);
  text-align: left;

  &:hover {
    background: var(--bg-secondary);
  }

  &.active {
    background: var(--accent-primary-glow);
  }
}

.teammate-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}

.teammate-name,
.teammate-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.teammate-name {
  font-size: 13.5px;
  font-weight: 600;
}

.teammate-title {
  font-size: 11.5px;
  color: var(--text-muted);
}

.team-form {
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.form-heading {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.avatar-block {
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 14px;
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
}

.avatar-preview {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 88px;
  height: 88px;
  flex-shrink: 0;
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
}

.avatar-controls {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.avatar-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.swatches {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.swatch {
  @include reset-button;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 2px solid transparent;
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.12);
  transition: transform var(--transition-fast);

  &:hover {
    transform: scale(1.12);
  }

  &.active {
    border-color: var(--text-primary);
  }
}

.auto-swatch {
  width: auto;
  padding: 0 8px;
  border-radius: 11px;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 11px;
  border: 1px solid var(--border-subtle);

  &:hover {
    transform: none;
  }

  &.active {
    border-color: var(--text-primary);
    color: var(--text-primary);
  }
}

.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.field-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.field-input {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: 13px;
  font-family: inherit;

  &:focus {
    outline: none;
    border-color: var(--accent-primary);
  }
}

.field-textarea {
  resize: vertical;
  line-height: 1.6;
}

.directory-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
}

.directory-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.icon-btn {
  @include reset-button;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  color: var(--text-muted);

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
}

.add-directory {
  align-self: flex-start;
}

.form-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.btn {
  @include reset-button;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
}

.btn-ghost {
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);

  &:hover {
    background: var(--bg-secondary);
    color: var(--text-primary);
  }
}

.btn-primary {
  background: var(--accent-primary);
  color: #fff;

  &:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
}

.hint {
  margin: 0;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.5;
}

.error-line,
.notice-line {
  margin: 0 0 12px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  font-size: 13px;
}

.error-line {
  background: rgba(239, 68, 68, 0.1);
  color: #ef4444;
}

.notice-line {
  background: rgba(16, 185, 129, 0.1);
  color: #10b981;
}

@media (max-width: 860px) {
  .team-grid {
    grid-template-columns: 1fr;
  }

  .form-grid {
    grid-template-columns: 1fr;
  }
}
</style>
