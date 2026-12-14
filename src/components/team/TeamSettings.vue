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
        <!-- #172 迁移：整队导出 / 导入 -->
        <button class="btn btn-ghost" type="button" data-testid="transfer-export-open" @click="transferExportOpen = true">
          <Download :size="16" />
          <span>{{ t('team.transfer.exportAction') }}</span>
        </button>
        <button class="btn btn-ghost" type="button" data-testid="transfer-import-open" @click="transferImportOpen = true">
          <Upload :size="16" />
          <span>{{ t('team.transfer.importTitle') }}</span>
        </button>
        <!-- #172 模板分享：从模板文件导入 -->
        <button class="btn btn-ghost" type="button" data-testid="template-import-open" @click="templateImportOpen = true">
          <FileUp :size="16" />
          <span>{{ t('team.transfer.templateImport') }}</span>
        </button>
      </div>
    </header>

    <Transition name="import-slide">
      <div v-if="showImport" class="import-panel">
        <div class="import-panel-header">
          <div class="import-panel-title">
            <Upload :size="15" class="import-panel-icon" aria-hidden="true" />
            <span>{{ t('team.importTemplate') }}</span>
          </div>
          <button class="import-close" type="button" :aria-label="t('common.close')" @click="showImport = false">
            <X :size="15" />
          </button>
        </div>

        <div class="import-panel-body">
          <p v-if="loadingTemplates" class="import-loading-hint">
            <Loader2 :size="13" class="spin" aria-hidden="true" />
            {{ t('team.templateLoading') }}
          </p>
          <template v-else>
            <div class="field">
              <span class="field-label">{{ t('team.templatePick') }}</span>
              <TeamSelectField
                v-model="templateKey"
                :options="templateSelectOptions"
                :placeholder="t('team.templatePickPlaceholder')"
                test-id="template-picker"
              />
            </div>
            <p v-if="templateOptions.length === 0" class="hint">
              {{ t('team.templateEmpty') }}
            </p>

            <div v-if="selectedTemplatePreview" class="template-preview">
              <div class="template-preview-name">{{ templateName(selectedTemplatePreview.agent) }}</div>
              <p v-if="templateDescription" class="template-preview-desc">{{ templateDescription }}</p>
              <div class="template-preview-tags">
                <span class="template-tag">{{ templateSourceLabel }}</span>
                <span v-if="templateModelLabel" class="template-tag">{{ templateModelLabel }}</span>
              </div>
            </div>

            <div class="import-actions">
              <button
                class="btn btn-primary import-btn"
                type="button"
                :disabled="!templateKey || importing"
                @click="importSelected"
              >
                <Loader2 v-if="importing" :size="14" class="spin" aria-hidden="true" />
                <Upload v-else :size="14" aria-hidden="true" />
                <span>{{ importing ? t('team.importing') : t('team.importTemplate') }}</span>
              </button>
              <button class="btn btn-ghost" type="button" :disabled="importing" @click="showImport = false">
                {{ t('common.cancel') }}
              </button>
            </div>
          </template>
        </div>
      </div>
    </Transition>

    <Transition name="feedback">
      <p v-if="errorText" class="error-line" key="error">{{ errorText }}</p>
      <p v-else-if="notice" class="notice-line" key="notice">{{ notice }}</p>
    </Transition>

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
          <Transition name="feedback">
            <span v-if="savedFlash" class="saved-flash" key="saved">
              <Check :size="14" aria-hidden="true" />
              {{ t('team.saved') }}
            </span>
            <span v-else class="hint" key="hint">{{ t('team.requiredHint') }}</span>
          </Transition>
          <button data-testid="teammate-save" class="btn btn-primary save-btn" type="button" :disabled="saving || !canSave" @click="save">
            <Loader2 v-if="saving" :size="14" class="spin" aria-hidden="true" />
            <Check v-else-if="savedFlash" :size="14" aria-hidden="true" />
            <span>{{ saving ? t('team.saving') : t('team.save') }}</span>
          </button>
        </footer>
      </section>
    </div>

    <!-- #172 迁移与模板分享对话框 -->
    <TeamTransferExportDialog :visible="transferExportOpen" @cancel="transferExportOpen = false" />
    <TeamTransferImportDialog
      :visible="transferImportOpen"
      @cancel="transferImportOpen = false"
      @done="transferImportOpen = false"
    />
    <TeamTemplateDialog
      :visible="templateImportOpen"
      intent="import"
      @cancel="templateImportOpen = false"
      @done="templateImportOpen = false"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { FolderPlus, Check, Download, FileUp, Loader2, Plus, Upload, X } from 'lucide-vue-next'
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
import TeamTransferExportDialog from './TeamTransferExportDialog.vue'
import TeamTransferImportDialog from './TeamTransferImportDialog.vue'
import TeamTemplateDialog from './TeamTemplateDialog.vue'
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

const { t, locale } = useI18n()
const settingsStore = useSettingsStore()
const { getConfiguredProviderModels } = useModelSelector()

/** 当前界面是否为中文；模板名称/描述/分类按语言切换。 */
function isZh(): boolean {
  return String(locale.value).toLowerCase().startsWith('zh')
}

/** 模板条目的显示名：中文环境优先 nameZh。 */
function templateName(agent: AgentDef): string {
  return isZh() ? (agent.nameZh || agent.name) : agent.name
}

/** 模板条目的描述：中文环境优先 description_zh，否则回退英文首行。 */
function templateDescriptionText(agent: AgentDef): string {
  const english = firstLine(agent.description)
  return isZh() ? (agent.descriptionZh || english) : english
}

const CATEGORY_I18N_KEYS: Record<string, string> = {
  reviewer: 'team.templateCategory.reviewer',
  builder: 'team.templateCategory.builder',
  architect: 'team.templateCategory.architect',
  security: 'team.templateCategory.security',
  office: 'team.templateCategory.office',
  research: 'team.templateCategory.research',
  finance: 'team.templateCategory.finance',
  investment: 'team.templateCategory.investment',
  design: 'team.templateCategory.design',
  creative: 'team.templateCategory.creative',
  productivity: 'team.templateCategory.productivity',
  general: 'team.templateCategory.general',
}

/** 分类 pill：翻译已知分类，未登记的分类保留原值。 */
function templateTag(agent: AgentDef): string | undefined {
  if (!agent.category) return undefined
  const key = CATEGORY_I18N_KEYS[agent.category]
  return key ? t(key) : agent.category
}

const teammates = ref<TeammateSummary[]>([])
const selectedId = ref<string | null>(null)
const selectedTeamId = ref<string | null>(null)
const loading = ref(true)
const saving = ref(false)
const savedFlash = ref(false)
const notice = ref('')
const errorText = ref('')

let savedFlashTimer: ReturnType<typeof setTimeout> | null = null

const showImport = ref(false)
/** #172 迁移与模板对话框开关。 */
const transferExportOpen = ref(false)
const transferImportOpen = ref(false)
const templateImportOpen = ref(false)
const templates = ref<AgentDef[]>([])
const loadingTemplates = ref(false)
const templateKey = ref('')
const importing = ref(false)

const form = reactive<FormState>(emptyForm())

/** 名字与模型为必填，两者都有值才可保存。 */
const canSave = computed(() => form.name.trim() !== '' && form.model !== '')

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
    label: templateName(option.agent),
    section: t('team.templateChatAgent'),
    description: templateDescriptionText(option.agent),
    descriptionAlt:
      isZh() && option.agent.descriptionZh ? firstLine(option.agent.description) : undefined,
    tag: templateTag(option.agent),
  })),
  ...workAssistantOptions.value.map((option) => ({
    value: option.key,
    label: templateName(option.agent),
    section: t('team.templateWorkAssistant'),
    description: templateDescriptionText(option.agent),
    descriptionAlt:
      isZh() && option.agent.descriptionZh ? firstLine(option.agent.description) : undefined,
    tag: templateTag(option.agent),
  })),
])

const selectedTemplatePreview = computed(() =>
  templateOptions.value.find((entry) => entry.key === templateKey.value) ?? null,
)

const templateDescription = computed(() => {
  const agent = selectedTemplatePreview.value?.agent
  if (!agent) return ''
  return isZh() ? (agent.descriptionZh || agent.description || '') : (agent.description || '')
})

const templateSourceLabel = computed(() => {
  const source = selectedTemplatePreview.value?.source
  if (!source) return ''
  return source === 'work-assistant'
    ? t('team.templateWorkAssistant')
    : t('team.templateChatAgent')
})

const templateModelLabel = computed(() => {
  const agent = selectedTemplatePreview.value?.agent
  if (!agent?.model) return ''
  return agent.model
})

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
  if (savedFlashTimer) clearTimeout(savedFlashTimer)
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
  clearSavedFlash()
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
  clearSavedFlash()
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

function clearSavedFlash(): void {
  if (savedFlashTimer) {
    clearTimeout(savedFlashTimer)
    savedFlashTimer = null
  }
  savedFlash.value = false
}

async function save(): Promise<void> {
  if (saving.value) return
  saving.value = true
  clearSavedFlash()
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
    savedFlash.value = true
    savedFlashTimer = setTimeout(clearSavedFlash, 2500)
  } catch {
    errorText.value = t('team.errors.unknown')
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

/** 提取描述的首行，用于下拉列表和预览面板的简短展示。 */
function firstLine(text: string | undefined): string {
  if (!text) return ''
  return text.split(/[\n。.]/)[0]?.trim().slice(0, 120) || ''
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
  const english = agent.description || ''
  const text = isZh() ? (agent.descriptionZh || english) : english
  const firstLine = text.split(/[\n。.]/)[0]?.trim() || agent.category || ''
  return firstLine.slice(0, TEAMMATE_TITLE_MAX_LENGTH)
}

async function importSelected(): Promise<void> {
  if (importing.value) return
  const option = templateOptions.value.find((entry) => entry.key === templateKey.value)
  if (!option) return
  importing.value = true
  errorText.value = ''
  notice.value = ''
  try {
    const template: TeammateTemplateDraft = {
      source: option.source,
      name: templateName(option.agent),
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
  } catch {
    errorText.value = t('team.errors.unknown')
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

// ── Import panel ──────────────────────────────────────────────
.import-panel {
  margin-bottom: 20px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  overflow: hidden;
}

.import-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
}

.import-panel-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: var(--text-sm-plus);
  font-weight: 600;
  color: var(--text-primary);
}

.import-panel-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.import-close {
  @include reset-button;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: var(--radius-xs);
  color: var(--text-muted);
  transition: background var(--transition-fast), color var(--transition-fast);

  &:hover {
    background: var(--bg-tertiary, var(--bg-secondary));
    color: var(--text-primary);
  }
}

.import-panel-body {
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.import-loading-hint {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  padding: 10px 0;
  font-size: var(--text-sm);
  color: var(--text-muted);
}

.template-preview {
  padding: 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.template-preview-name {
  font-size: var(--text-sm-plus);
  font-weight: 600;
  color: var(--text-primary);
}

.template-preview-desc {
  margin: 0;
  font-size: var(--text-sm);
  line-height: 1.55;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.template-preview-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.template-tag {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  font-size: var(--text-2xs);
  font-weight: 500;
  color: var(--text-secondary);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-full, 100px);
}

.import-actions {
  display: flex;
  gap: 8px;
  margin-top: 2px;
}

.import-btn {
  &:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  &:not(:disabled):hover {
    filter: brightness(1.08);
  }
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

// Slide transition for import panel
.import-slide-enter-active,
.import-slide-leave-active {
  transition: opacity var(--transition-fast), transform var(--transition-fast), max-height var(--transition-fast);
  max-height: 400px;
  overflow: hidden;
}

.import-slide-enter-from,
.import-slide-leave-to {
  opacity: 0;
  transform: translateY(-6px);
  max-height: 0;
}

@media (prefers-reduced-motion: reduce) {
  .import-slide-enter-active,
  .import-slide-leave-active {
    transition: opacity 100ms ease;
  }

  .feedback-enter-active,
  .feedback-leave-active {
    transition: opacity 100ms ease;
  }
}

// Inline feedback (error / notice / saved flash) transition
.feedback-enter-active,
.feedback-leave-active {
  transition: opacity var(--transition-fast), transform var(--transition-fast);
}

.feedback-enter-from,
.feedback-leave-to {
  opacity: 0;
  transform: translateY(-3px);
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

.saved-flash {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--text-sm);
  font-weight: 500;
  color: #10b981;
}

.save-btn {
  transition: opacity var(--transition-fast);

  &:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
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
