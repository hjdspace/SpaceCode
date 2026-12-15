<template>
  <div class="entity-settings-panel">
    <header class="settings-header">
      <span class="settings-title">{{ t('team.agentSettingsTitle') }}</span>
      <button
        type="button"
        class="header-close"
        :aria-label="t('common.close')"
        @click="appStore.closeInfoTab(tabId)"
      >
        <X :size="15" />
      </button>
    </header>

    <div v-if="!teammate" class="settings-empty">{{ t('team.settingsMissing') }}</div>

    <div v-else class="settings-content">
      <div class="avatar-block">
        <TeammateAvatar
          :seed="avatar.seed || teammate.avatarSeed"
          :hue="avatar.hue"
          :color="avatar.color"
          :shape="avatar.shape"
          :face="avatar.face"
          :url="avatar.url || null"
          :size="62"
          :label="form.name"
        />
        <button
          type="button"
          class="avatar-edit"
          :aria-label="t('team.editAvatar')"
          :title="t('team.editAvatar')"
          @click="avatarOpen = !avatarOpen"
        >
          <Pencil :size="12" />
        </button>
      </div>

      <div v-if="avatarOpen" class="avatar-editor">
        <div class="avatar-selects">
          <label class="field compact">
            <span class="field-label">{{ t('team.avatarSeed') }}</span>
            <input
              v-model="avatar.seed"
              class="field-input"
              spellcheck="false"
              @blur="saveAvatarSeed"
            />
          </label>
          <label class="field compact">
            <span class="field-label">{{ t('team.avatarUrl') }}</span>
            <input
              v-model="avatar.url"
              class="field-input"
              spellcheck="false"
              @blur="saveAvatarUrl"
            />
          </label>
        </div>
        <div class="swatches">
          <button
            type="button"
            class="swatch auto"
            :class="{ active: avatar.hue === null && !avatar.color }"
            :title="t('team.avatarAuto')"
            @click="setAvatarHue(null)"
          >
            <Sparkles :size="13" />
          </button>
          <button
            v-for="hue in TEAMMATE_AVATAR_HUES"
            :key="hue"
            type="button"
            class="swatch"
            :class="{ active: avatar.hue === hue && !avatar.color }"
            :style="{ background: TEAMMATE_AVATAR_HUE_COLORS[hue] }"
            :title="t(`team.avatarHueNames.${hue}`)"
            @click="setAvatarHue(hue)"
          />
        </div>
        <div class="avatar-selects">
          <label class="field compact">
            <span class="field-label">{{ t('team.avatarShape') }}</span>
            <TeamSelectField
              :model-value="avatar.shape ?? ''"
              :options="shapeOptions"
              @update:model-value="setAvatarShape"
            />
          </label>
          <label class="field compact">
            <span class="field-label">{{ t('team.avatarFace') }}</span>
            <TeamSelectField
              :model-value="avatar.face ?? ''"
              :options="faceOptions"
              @update:model-value="setAvatarFace"
            />
          </label>
        </div>
      </div>

      <label class="field">
        <span class="field-label">{{ t('team.settingsNameLabel') }}</span>
        <input
          v-model="form.name"
          class="field-input"
          :placeholder="t('team.namePlaceholder')"
          @blur="saveName"
          @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
        />
      </label>

      <label class="field">
        <span class="field-label">{{ t('team.settingsTitleLabel') }}</span>
        <input
          v-model="form.title"
          class="field-input"
          :placeholder="t('team.titlePlaceholder')"
          @blur="saveTitle"
        />
      </label>

      <label class="field">
        <span class="field-label">{{ t('team.description') }}</span>
        <textarea
          v-model="form.instructions"
          class="field-input field-textarea"
          rows="3"
          :placeholder="t('team.instructionsPlaceholder')"
          @blur="saveInstructions"
        />
      </label>

      <div class="settings-group-label">{{ t('team.settingsGroupCore') }}</div>
      <div class="settings-rows">
        <div class="settings-row">
          <Building2 :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.provider') }}</span>
          <div class="row-control">
            <TeamSelectField
              :model-value="form.provider"
              :options="providerOptions"
              :placeholder="t('team.providerEmpty')"
              @update:model-value="setProvider"
            />
          </div>
        </div>
        <div class="settings-row">
          <Cpu :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.model') }}</span>
          <div class="row-control">
            <TeamSelectField
              :model-value="form.model"
              :options="modelOptions"
              :placeholder="t('team.modelEmpty')"
              @update:model-value="setModel"
            />
          </div>
        </div>
        <div class="settings-row">
          <Gauge :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.reasoningEffort') }}</span>
          <div class="row-control">
            <TeamSelectField
              :model-value="form.reasoningEffort"
              :options="effortOptions"
              @update:model-value="setEffort"
            />
          </div>
        </div>
        <button
          type="button"
          class="settings-row row-button"
          data-testid="agent-backup-models"
          @click="backupEditorOpen = !backupEditorOpen"
        >
          <Layers :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.backupModels.label') }}</span>
          <span class="row-value">{{ backupSummary }}</span>
          <ChevronRight :size="14" class="row-chevron" :class="{ open: backupEditorOpen }" aria-hidden="true" />
        </button>
      </div>
      <p class="settings-hint">{{ t('team.modelAppliesNextSpawn') }}</p>

      <!-- 备用模型（#170）：主模型失败时按顺序切换；上限 8，可上下移动与删除 -->
      <div v-if="backupEditorOpen" class="backup-editor" data-testid="agent-backup-editor">
        <p class="backup-hint">{{ t('team.backupModels.hint') }}</p>
        <div
          v-for="(entry, index) in form.backupModels"
          :key="`${index}-${entry.provider}`"
          class="backup-row"
        >
          <div class="backup-row-controls">
            <TeamSelectField
              :model-value="entry.provider"
              :options="providerOptions"
              :placeholder="t('team.providerEmpty')"
              @update:model-value="(value: string) => setBackupProvider(index, value)"
            />
            <TeamSelectField
              :model-value="entry.model"
              :options="modelsForProvider(entry.provider)"
              :placeholder="t('team.modelEmpty')"
              @update:model-value="(value: string) => setBackupModel(index, value)"
            />
            <TeamSelectField
              :model-value="entry.effort"
              :options="effortOptions"
              @update:model-value="(value: string) => setBackupEffort(index, value as EffortLevel)"
            />
          </div>
          <div class="backup-row-actions">
            <button
              type="button"
              class="backup-action"
              :disabled="index === 0"
              :aria-label="t('team.backupModels.moveUp')"
              @click="moveBackupModel(index, -1)"
            >
              ↑
            </button>
            <button
              type="button"
              class="backup-action"
              :disabled="index === form.backupModels.length - 1"
              :aria-label="t('team.backupModels.moveDown')"
              @click="moveBackupModel(index, 1)"
            >
              ↓
            </button>
            <button
              type="button"
              class="backup-action"
              :aria-label="t('team.backupModels.remove')"
              @click="removeBackupModel(index)"
            >
              <X :size="13" />
            </button>
          </div>
        </div>
        <button
          v-if="form.backupModels.length < MAX_BACKUP_MODELS"
          type="button"
          class="backup-add"
          data-testid="agent-backup-add"
          @click="addBackupModel"
        >
          + {{ t('team.backupModels.add') }}
        </button>
      </div>

      <div class="settings-group-label">{{ t('team.settingsGroupRules') }}</div>
      <div class="settings-rows">
        <div class="settings-row">
          <ShieldCheck :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.permissionProfile') }}</span>
          <div class="row-control">
            <TeamSelectField
              :model-value="form.permissionProfile"
              :options="permissionOptions"
              test-id="agent-permission"
              @update:model-value="setPermission"
            />
          </div>
        </div>
        <div class="settings-row automation-row">
          <Terminal :size="15" class="row-icon" aria-hidden="true" />
          <div class="row-text">
            <span class="row-label">{{ t('team.automation.label') }}</span>
            <span class="row-hint">{{ t('team.automation.hint') }}</span>
          </div>
          <label class="automation-toggle">
            <input
              type="checkbox"
              class="automation-toggle-input"
              :checked="automationEnabled"
              :disabled="automationBusy"
              data-testid="agent-automation-toggle"
              @change="toggleAutomation"
            />
            <span class="automation-toggle-track" aria-hidden="true">
              <span class="automation-toggle-knob" />
            </span>
          </label>
        </div>
        <button
          type="button"
          class="settings-row row-button"
          data-testid="agent-directories"
          @click="directoryDialogOpen = true"
        >
          <Folder :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.directoryBindings') }}</span>
          <span class="row-value" :title="directoryTitle">{{ directorySummary }}</span>
          <ChevronRight :size="14" class="row-chevron" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="settings-row row-button"
          data-testid="agent-skills"
          @click="openSkillsPicker"
        >
          <Puzzle :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.skills') }}</span>
          <span class="row-value">{{ t('team.assignedCount', { count: form.skills.length }) }}</span>
          <ChevronRight :size="14" class="row-chevron" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="settings-row row-button"
          data-testid="agent-mcp"
          @click="openMcpPicker"
        >
          <Server :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.mcpServers') }}</span>
          <span class="row-value">{{ t('team.assignedCount', { count: form.mcpServers.length }) }}</span>
          <ChevronRight :size="14" class="row-chevron" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="settings-row row-button"
          data-testid="agent-memory"
          @click="memoryDialogOpen = true"
        >
          <Brain :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.memory.rowLabel') }}</span>
          <span class="row-value" :class="{ 'row-value-error': memoryOverflow }">
            {{ memoryOverflow ? t('team.memory.rowOverflow') : t('team.memory.rowValue') }}
          </span>
          <ChevronRight :size="14" class="row-chevron" aria-hidden="true" />
        </button>
        <!-- #172 模板分享：队友设置面板底部一行「导出为模板」 -->
        <button
          type="button"
          class="settings-row row-button"
          data-testid="agent-export-template"
          @click="templateOpen = true"
        >
          <Share2 :size="15" class="row-icon" aria-hidden="true" />
          <span class="row-label">{{ t('team.transfer.templateRow') }}</span>
          <span class="row-value">{{ t('team.transfer.templateRowValue') }}</span>
          <ChevronRight :size="14" class="row-chevron" aria-hidden="true" />
        </button>
      </div>

      <p v-if="errorText" class="settings-error" role="alert">{{ errorText }}</p>
      <p v-else-if="saveState === 'saving'" class="settings-status">{{ t('team.saving') }}</p>
      <p v-else-if="saveState === 'saved'" class="settings-status">{{ t('team.saved') }}</p>
    </div>

    <Teleport to="body">
      <Transition name="team-picker">
        <div
          v-if="directoryDialogOpen"
          class="dialog-overlay"
          role="dialog"
          aria-modal="true"
          :aria-label="t('team.directoryBindings')"
          data-testid="agent-directories-dialog"
          tabindex="-1"
          @click.self="directoryDialogOpen = false"
          @keydown.esc="directoryDialogOpen = false"
        >
          <div class="dialog-card">
            <header class="dialog-header">
              <h3 class="dialog-title">{{ t('team.directoryBindings') }}</h3>
              <button
                type="button"
                class="dialog-close"
                :aria-label="t('common.close')"
                @click="directoryDialogOpen = false"
              >
                <X :size="16" aria-hidden="true" />
              </button>
            </header>
            <div class="dialog-body">
              <div v-for="dir in form.directoryBindings" :key="dir" class="list-row">
                <span class="list-text" :title="dir" dir="auto">{{ dir }}</span>
                <button
                  type="button"
                  class="list-remove"
                  :aria-label="t('team.removeDirectory')"
                  @click="removeDirectory(dir)"
                >
                  <X :size="13" />
                </button>
              </div>
              <p v-if="form.directoryBindings.length === 0" class="dialog-empty">
                {{ t('team.directoryNone') }}
              </p>
              <button type="button" class="list-add" @click="addDirectory">
                <FolderPlus :size="13" aria-hidden="true" />
                <span>{{ t('team.addDirectory') }}</span>
              </button>
            </div>
            <footer class="dialog-footer">
              <span class="footer-count">
                {{ t('team.directoryCount', { count: form.directoryBindings.length }) }}
              </span>
              <button
                type="button"
                class="dialog-done"
                @click="directoryDialogOpen = false"
              >
                {{ t('team.pickerDone') }}
              </button>
            </footer>
          </div>
        </div>
      </Transition>
    </Teleport>

    <TeamListPickerDialog
      :visible="skillsPickerOpen"
      :title="t('team.skillPickerTitle')"
      :groups="skillGroups"
      :model-value="form.skills"
      :search-placeholder="t('team.pickerSearchPlaceholder')"
      :empty-text="skillsLoading ? t('team.pickerLoading') : t('team.pickerEmpty')"
      :assigned-empty-text="t('team.skillsAssignedEmpty')"
      test-id="agent-skills-picker"
      @update:model-value="onSkillsPicked"
      @cancel="skillsPickerOpen = false"
    />
    <TeamListPickerDialog
      :visible="mcpPickerOpen"
      :title="t('team.mcpPickerTitle')"
      :groups="mcpGroups"
      :model-value="form.mcpServers"
      :search-placeholder="t('team.pickerSearchPlaceholder')"
      :empty-text="mcpLoading ? t('team.pickerLoading') : t('team.pickerEmpty')"
      :assigned-empty-text="t('team.mcpAssignedEmpty')"
      test-id="agent-mcp-picker"
      @update:model-value="onMcpServersPicked"
      @cancel="mcpPickerOpen = false"
    />
    <TeammateMemoryDialog
      :visible="memoryDialogOpen"
      :teammate-id="teammateId"
      @close="memoryDialogOpen = false"
    />
    <TeamTemplateDialog
      :visible="templateOpen"
      intent="export"
      :teammate-id="teammateId"
      @cancel="templateOpen = false"
      @done="templateOpen = false"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Brain,
  Building2,
  ChevronRight,
  Share2,
  Cpu,
  Folder,
  FolderPlus,
  Gauge,
  Layers,
  Pencil,
  Puzzle,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
  X,
} from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
import { useTeamStore } from '@/stores/team'
import { agentMemoryApi } from '@/lib/team/agentMemoryApi'
import { useSettingsStore } from '@/stores/settings'
import { useMcpStore } from '@/stores/mcp'
import { isBuiltinServer } from '@/lib/builtinMcp'
import { api } from '@/services/electronAPI'
import { FALLBACK_MODELS } from '@/lib/providerModels'
import type { ProviderTarget } from '@/lib/providerConnection'
import type { TeammatePatch, TeammateSummary } from '@/shared/channels/team'
import { TEAMMATE_PERMISSION_PROFILES } from '@/shared/channels/team'
import type { PermissionMode } from '@/shared/channels/claudeCode'
import { EFFORT_LEVELS, type EffortLevel } from '@/shared/effort'
import { MAX_BACKUP_MODELS, type ModelRef } from '@/shared/modelFailover'
import {
  TEAMMATE_AVATAR_FACES,
  TEAMMATE_AVATAR_HUES,
  TEAMMATE_AVATAR_HUE_COLORS,
  TEAMMATE_AVATAR_SHAPES,
  isTeammateAvatarSeed,
  type TeammateAvatarFace,
  type TeammateAvatarHue,
  type TeammateAvatarShape,
} from '@/shared/teammateAvatar'
import TeammateAvatar from './TeammateAvatar.vue'
import TeammateMemoryDialog from './TeammateMemoryDialog.vue'
import TeamTemplateDialog from './TeamTemplateDialog.vue'
import TeamListPickerDialog, { type TeamPickerGroup, type TeamPickerItem } from './TeamListPickerDialog.vue'
import TeamSelectField, { type TeamSelectOption } from './TeamSelectField.vue'

const props = defineProps<{ teammateId: string }>()

const { t } = useI18n()
const appStore = useAppStore()
const teamStore = useTeamStore()
const settingsStore = useSettingsStore()
const mcpStore = useMcpStore()

const tabId = `team-agent-settings:${props.teammateId}`
const teammate = computed(() => teamStore.teammateById(props.teammateId))

const form = reactive({
  name: '',
  title: '',
  instructions: '',
  provider: '',
  model: '',
  reasoningEffort: 'high' as EffortLevel,
  backupModels: [] as ModelRef[],
  permissionProfile: 'default' as PermissionMode,
  directoryBindings: [] as string[],
  skills: [] as string[],
  mcpServers: [] as string[],
})

const avatar = reactive<{
  seed: string
  url: string
  hue: TeammateAvatarHue | null
  color: string | null
  shape: TeammateAvatarShape | null
  face: TeammateAvatarFace | null
}>({ seed: '', url: '', hue: null, color: null, shape: null, face: null })

const avatarOpen = ref(false)
const directoryDialogOpen = ref(false)
const memoryDialogOpen = ref(false)
/** #172 模板分享对话框（导出当前队友）。 */
const templateOpen = ref(false)
const backupEditorOpen = ref(false)
/** 必需记忆超预算时，设置行直接提示「去清理」，不必等用户点开弹窗。 */
const memoryOverflow = ref(false)

async function refreshMemoryUsage(): Promise<void> {
  try {
    const list = await agentMemoryApi.list(props.teammateId)
    memoryOverflow.value = list.usage.overflow
  } catch {
    memoryOverflow.value = false
  }
}

watch(() => props.teammateId, () => { void refreshMemoryUsage() }, { immediate: true })
const saveState = ref<'idle' | 'saving' | 'saved'>('idle')
const errorText = ref('')
let savedTimer: ReturnType<typeof setTimeout> | null = null
let initializedFor: string | null = null

function syncFrom(teammateValue: TeammateSummary): void {
  form.name = teammateValue.name
  form.title = teammateValue.title
  form.instructions = teammateValue.instructions
  form.provider = teammateValue.provider
  form.model = teammateValue.model
  form.reasoningEffort = teammateValue.reasoningEffort
  form.backupModels = (teammateValue.backupModels ?? []).map(ref => ({ ...ref }))
  form.permissionProfile = teammateValue.permissionProfile
  form.directoryBindings = [...teammateValue.directoryBindings]
  form.skills = [...teammateValue.skills]
  form.mcpServers = [...teammateValue.mcpServers]
  avatar.seed = teammateValue.avatarSeed
  avatar.url = teammateValue.avatarUrl ?? ''
  avatar.hue = teammateValue.avatarHue
  avatar.color = teammateValue.avatarColor
  avatar.shape = teammateValue.avatarShape
  avatar.face = teammateValue.avatarFace
}

/** 目录行的单行摘要：0 项给空态文案，1 项直接给路径，多项给数量。 */
const directoryTitle = computed(() => form.directoryBindings.join('\n'))
const directorySummary = computed(() => {
  const count = form.directoryBindings.length
  if (count === 0) return t('team.directoryNone')
  if (count === 1) return form.directoryBindings[0]
  return t('team.directoryCount', { count })
})

watch(
  teammate,
  (value) => {
    if (!value) return
    if (initializedFor === value.id) return
    initializedFor = value.id
    syncFrom(value)
  },
  { immediate: true },
)

/** 引擎会话认识的供应商值域（engineSessionConfig 的 PROVIDER_BY_AUTH_METHOD 值域）。 */
const PROVIDER_TARGETS: readonly ProviderTarget[] = ['anthropic', 'openai', 'gemini']

function isProviderTarget(value: string): value is ProviderTarget {
  return (PROVIDER_TARGETS as readonly string[]).includes(value)
}

const providerOptions = computed<TeamSelectOption[]>(() => {
  const options: TeamSelectOption[] = PROVIDER_TARGETS.map((target) => ({
    value: target,
    label: t(`team.providerNames.${target}`),
  }))
  // 历史自定义值仍在库里时保留为可选项，避免触发器退化成占位文案
  if (form.provider && !isProviderTarget(form.provider)) {
    options.unshift({ value: form.provider, label: form.provider })
  }
  return options
})

/**
 * 某供应商可选的模型：设置页该供应商槽位配置优先。
 * 仅当用户完全没配置任何模型时，才展示共享兜底清单作为参考候选 ——
 * 已经配了模型还把硬编码的 gpt / claude 条目塞进去会误导用户。
 */
function modelsForProvider(provider: string): TeamSelectOption[] {
  if (!isProviderTarget(provider)) {
    return form.model ? [{ label: form.model, value: form.model }] : []
  }
  const config =
    provider === 'anthropic'
      ? settingsStore.anthropicConfig
      : provider === 'openai'
        ? settingsStore.openaiConfig
        : settingsStore.geminiConfig
  const options: TeamSelectOption[] = []
  const seen = new Set<string>()
  for (const value of [config?.sonnetModel, config?.haikuModel, config?.opusModel]) {
    if (value && !seen.has(value)) {
      seen.add(value)
      options.push({ label: value, value })
    }
  }
  // 只有用户完全没配置任何模型时，才用兜底清单提供参考候选
  if (options.length === 0) {
    for (const model of FALLBACK_MODELS[provider]) {
      if (!seen.has(model.id)) {
        seen.add(model.id)
        options.push({ label: model.name, value: model.id })
      }
    }
  }
  return options
}

const modelOptions = computed<TeamSelectOption[]>(() => {
  const options = modelsForProvider(form.provider)
  if (form.model && !options.some((option) => option.value === form.model)) {
    options.unshift({ label: form.model, value: form.model })
  }
  return options
})

const effortOptions = computed<TeamSelectOption[]>(() =>
  EFFORT_LEVELS.map((level) => ({ value: level, label: level })),
)

// ── 备用模型（#170）──────────────────────────────────────────────
const backupSummary = computed(() => (
  form.backupModels.length === 0
    ? t('team.backupModels.none')
    : t('team.backupModels.count', { count: form.backupModels.length })
))

/** 只把「已经选好模型」的条目写回主进程；空模型行是本地编辑占位，不入库。 */
function persistBackupModels(): void {
  const models = form.backupModels
    .filter(entry => entry.model.trim() !== '')
    .map(entry => ({ ...entry }))
  void savePatch({ backupModels: models })
}

function addBackupModel(): void {
  if (form.backupModels.length >= MAX_BACKUP_MODELS) return
  form.backupModels.push({
    provider: form.provider || 'anthropic',
    model: '',
    effort: form.reasoningEffort,
  })
}

function removeBackupModel(index: number): void {
  form.backupModels.splice(index, 1)
  persistBackupModels()
}

function moveBackupModel(index: number, delta: number): void {
  const target = index + delta
  if (target < 0 || target >= form.backupModels.length) return
  const [entry] = form.backupModels.splice(index, 1)
  form.backupModels.splice(target, 0, entry)
  persistBackupModels()
}

function setBackupProvider(index: number, provider: string): void {
  const entry = form.backupModels[index]
  if (!entry) return
  entry.provider = provider
  // 换 provider 后原模型 id 不再成立，先清空等用户重选
  entry.model = ''
  persistBackupModels()
}

function setBackupModel(index: number, model: string): void {
  const entry = form.backupModels[index]
  if (!entry) return
  entry.model = model
  persistBackupModels()
}

function setBackupEffort(index: number, effort: EffortLevel): void {
  const entry = form.backupModels[index]
  if (!entry) return
  entry.effort = effort
  persistBackupModels()
}

const permissionOptions = computed<TeamSelectOption[]>(() =>
  TEAMMATE_PERMISSION_PROFILES.map((mode) => ({
    value: mode,
    label: t(`permission.modeSelector.${mode}`),
  })),
)

const shapeOptions = computed<TeamSelectOption[]>(() => [
  { label: t('team.avatarAuto'), value: '' },
  ...TEAMMATE_AVATAR_SHAPES.map((shape) => ({
    label: t(`team.avatarShapeNames.${shape}`),
    value: shape,
  })),
])

const faceOptions = computed<TeamSelectOption[]>(() => [
  { label: t('team.avatarAuto'), value: '' },
  ...TEAMMATE_AVATAR_FACES.map((face) => ({
    label: t(`team.avatarFaceNames.${face}`),
    value: face,
  })),
])

/** 本地脚本开关（#168）：主进程负责起停 loopback 服务与写凭据。 */
const automationEnabled = computed(
  () => teamStore.automationOf(props.teammateId)?.enabled === true,
)
const automationBusy = ref(false)

async function toggleAutomation(): Promise<void> {
  if (automationBusy.value) return
  automationBusy.value = true
  errorText.value = ''
  const error = await teamStore.setAutomation(props.teammateId, !automationEnabled.value)
  automationBusy.value = false
  if (error) {
    errorText.value = error.known ? t(error.i18nKey, error.params) : t('team.errors.unknown')
  }
}

async function savePatch(patch: TeammatePatch): Promise<void> {
  errorText.value = ''
  saveState.value = 'saving'
  const error = await teamStore.updateTeammate(props.teammateId, patch)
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

function current(): TeammateSummary | undefined {
  return teammate.value
}

function saveName(): void {
  const tm = current()
  if (!tm) return
  const name = form.name.trim()
  if (!name) {
    form.name = tm.name
    errorText.value = t('team.errors.invalidTeammateName')
    return
  }
  if (name === tm.name) return
  form.name = name
  void savePatch({ name })
}

function saveTitle(): void {
  const tm = current()
  if (!tm || form.title === tm.title) return
  void savePatch({ title: form.title })
}

function saveInstructions(): void {
  const tm = current()
  if (!tm || form.instructions === tm.instructions) return
  void savePatch({ instructions: form.instructions })
}

function setProvider(value: string): void {
  const tm = current()
  if (!tm || value === tm.provider) return
  form.provider = value
  const patch: TeammatePatch = { provider: value }
  // 供应商切换后模型候选随之变化：当前模型不在新供应商清单里时落到首个可用模型
  const models = modelsForProvider(value)
  if (models.length > 0 && !models.some((model) => model.value === form.model)) {
    form.model = models[0].value
    patch.model = models[0].value
  }
  void savePatch(patch)
}

function setModel(value: string): void {
  const tm = current()
  if (!tm || value === tm.model) return
  form.model = value
  void savePatch({ model: value })
}

function setEffort(value: string): void {
  const tm = current()
  if (!tm || value === tm.reasoningEffort) return
  form.reasoningEffort = value as EffortLevel
  void savePatch({ reasoningEffort: value as EffortLevel })
}

function setPermission(value: string): void {
  const tm = current()
  if (!tm || value === tm.permissionProfile) return
  form.permissionProfile = value as PermissionMode
  void savePatch({ permissionProfile: value as PermissionMode })
}

function setSkills(value: string[]): void {
  const tm = current()
  if (!tm) return
  form.skills = value
  void savePatch({ skills: value })
}

function setMcpServers(value: string[]): void {
  const tm = current()
  if (!tm) return
  form.mcpServers = value
  void savePatch({ mcpServers: value })
}

// ── 技能 / MCP 选择器弹窗 ────────────────────────────────────
// 值域全部来自主进程清单（skills:getSkills / getBundledSkills /
// mcp:getServers），用户在弹窗里勾选，不再手输技能名 / 服务器键名。

const skillsPickerOpen = ref(false)
const mcpPickerOpen = ref(false)
const skillsLoading = ref(false)
const mcpLoading = ref(false)
const skillGroups = ref<TeamPickerGroup[]>([])
const mcpGroups = ref<TeamPickerGroup[]>([])

/** 技能来源的分组顺序（与设置面板的展示口径一致：内置 → 项目 → 全局 → 其余）。 */
const SKILL_SOURCE_ORDER = ['builtin', 'project', 'global', 'installed', 'plugin'] as const

/** 选择器「本地」页签的口径：装在项目/全局目录或已安装的本机技能。 */
const LOCAL_SKILL_SOURCES = new Set(['project', 'global', 'installed'])

interface PickerSkill {
  name: string
  description?: string
  source?: string
}

async function openSkillsPicker(): Promise<void> {
  skillsPickerOpen.value = true
  // 每次打开都重拉：项目技能随 cwd 变化，技能也可能刚被安装/卸载。
  // 拉取失败时停留在空态（清单一项未选不会误伤：确认产出的全量数组
  // 保留历史值，用户直接取消即可）。
  skillsLoading.value = true
  skillGroups.value = []
  try {
    const cwd = teammate.value?.directoryBindings[0]
    const [discovered, bundled] = await Promise.all([
      api.skills?.getSkills(cwd) as Promise<{ skills?: PickerSkill[] } | null>,
      api.skills?.getBundledSkills() as Promise<{ skills?: PickerSkill[] } | null>,
    ])
    // 同名技能只留一处（展示顺序优先）；来源未知的归到最后一组，不静默丢弃。
    const byName = new Map<string, PickerSkill>()
    for (const skill of [...(discovered?.skills ?? []), ...(bundled?.skills ?? [])]) {
      if (skill.name && !byName.has(skill.name)) byName.set(skill.name, skill)
    }
    const buckets = new Map<string, TeamPickerItem[]>(
      SKILL_SOURCE_ORDER.map((source) => [source, [] as TeamPickerItem[]]),
    )
    for (const skill of byName.values()) {
      const bucket = buckets.get(skill.source ?? 'plugin') ?? buckets.get('plugin')!
      bucket.push({
        value: skill.name,
        label: skill.name,
        description: skill.description,
        local: LOCAL_SKILL_SOURCES.has(skill.source ?? ''),
      })
    }
    skillGroups.value = SKILL_SOURCE_ORDER
      .filter((source) => (buckets.get(source) ?? []).length > 0)
      .map((source) => ({
        label: t(`team.skillSource.${source}`),
        items: buckets.get(source)!,
      }))
  } finally {
    skillsLoading.value = false
  }
}

async function openMcpPicker(): Promise<void> {
  mcpPickerOpen.value = true
  mcpLoading.value = true
  mcpGroups.value = []
  try {
    await mcpStore.fetchServers()
    const builtin: TeamPickerItem[] = []
    const user: TeamPickerItem[] = []
    for (const server of mcpStore.serverList) {
      const item: TeamPickerItem = {
        value: server.name,
        label: server.name,
        description: server.command || server.url || '',
        local: !isBuiltinServer(server),
        // 未启用的仍可勾选：启用开关留在 MCP 设置页，助手设置只管用不用它
        hint: server.enabled === false ? t('team.mcpDisabled') : undefined,
      }
      // isBuiltinServer 即 _source 判定：内置预设与用户自建分开展示
      if (isBuiltinServer(server)) {
        builtin.push(item)
      } else {
        user.push(item)
      }
    }
    mcpGroups.value = [
      { label: t('team.mcpSource.builtin'), items: builtin },
      { label: t('team.mcpSource.user'), items: user },
    ].filter((group) => group.items.length > 0)
  } finally {
    mcpLoading.value = false
  }
}

function onSkillsPicked(value: string[]): void {
  skillsPickerOpen.value = false
  setSkills(value)
}

function onMcpServersPicked(value: string[]): void {
  mcpPickerOpen.value = false
  setMcpServers(value)
}

async function addDirectory(): Promise<void> {
  const result = await api.selectFolder()
  if (result.canceled || result.filePaths.length === 0) return
  const path = result.filePaths[0]
  if (form.directoryBindings.includes(path)) return
  form.directoryBindings = [...form.directoryBindings, path]
  void savePatch({ directoryBindings: form.directoryBindings })
}

function removeDirectory(path: string): void {
  form.directoryBindings = form.directoryBindings.filter((entry) => entry !== path)
  void savePatch({ directoryBindings: form.directoryBindings })
}

function saveAvatar(): void {
  void savePatch({
    avatarHue: avatar.hue,
    avatarColor: avatar.color,
    avatarShape: avatar.shape,
    avatarFace: avatar.face,
  })
}

/** 头像种子：空串表示恢复默认种子（主进程按 teammateId 生成）。 */
function saveAvatarSeed(): void {
  const tm = current()
  if (!tm) return
  const seed = avatar.seed.trim()
  if (seed === tm.avatarSeed) return
  // 与服务端同一约束（小写字母、数字、冒号、连字符），避免提交后只看到错误码
  if (seed !== '' && !isTeammateAvatarSeed(seed)) {
    avatar.seed = tm.avatarSeed
    errorText.value = t('team.errors.invalidAvatar')
    return
  }
  avatar.seed = seed
  void savePatch({ avatarSeed: seed })
}

/** 头像图片 URL：空串落库为 null，回退到生成的头像。 */
function saveAvatarUrl(): void {
  const tm = current()
  if (!tm) return
  const url = avatar.url.trim()
  if (url === (tm.avatarUrl ?? '')) return
  avatar.url = url
  void savePatch({ avatarUrl: url || null })
}

function setAvatarHue(hue: TeammateAvatarHue | null): void {
  avatar.hue = hue
  avatar.color = null
  saveAvatar()
}

function setAvatarShape(value: string): void {
  avatar.shape = value === '' ? null : (value as TeammateAvatarShape)
  saveAvatar()
}

function setAvatarFace(value: string): void {
  avatar.face = value === '' ? null : (value as TeammateAvatarFace)
  saveAvatar()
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
  width: 62px;
  height: 62px;
  margin: 8px auto 16px;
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

.avatar-editor {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin: 0 0 18px;
  padding: 12px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
}

.swatches {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.swatch {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 2px solid transparent;
  border-radius: 50%;
  background: var(--surface-glass);
  color: var(--text-muted);
  cursor: pointer;

  &.active {
    border-color: var(--accent-primary);
  }

  &.auto {
    background: var(--surface-glass-hover);
  }
}

.avatar-selects {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 17px;

  &.compact {
    margin-bottom: 0;
  }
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
  min-height: 88px;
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
  gap: 9px;
  min-height: 42px;
  padding: 6px 12px;

  & + & {
    border-top: 1px solid color-mix(in srgb, var(--surface-border) 60%, transparent);
  }
}

/* 单行可点击设置项：与截图一致的「图标 + 标签 + 右值 + 箭头」形态 */
.row-button {
  width: 100%;
  border: 0;
  background: transparent;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 120ms ease;

  &:hover {
    background: var(--surface-glass-hover);
  }
}

.row-value {
  margin-left: auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  color: var(--text-muted);
}

.row-chevron {
  flex-shrink: 0;
  color: var(--text-muted);

  &.open {
    transform: rotate(90deg);
  }
}

.settings-hint {
  margin: -14px 4px 18px;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

/* 备用模型编辑区（#170）：不新建页面，就地展开在核心设置下方 */
.backup-editor {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: -12px 0 20px;
  padding: 10px 12px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
}

.backup-hint {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.backup-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.backup-row-controls {
  display: grid;
  grid-template-columns: 1fr 1.4fr 0.8fr;
  gap: 6px;
  flex: 1;
  min-width: 0;
}

.backup-row-actions {
  display: flex;
  gap: 2px;
  flex-shrink: 0;
}

.backup-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }
}

.backup-add {
  align-self: flex-start;
  padding: 4px 10px;
  border: 1px dashed var(--surface-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
    border-color: var(--accent-primary);
  }
}

.row-value-error {
  color: var(--error);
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

/* 本地脚本（#168）：标签 + 说明两行，右侧开关与其它设置行的右侧控件对齐 */
.automation-row {
  align-items: flex-start;
}

.automation-row .row-icon {
  margin-top: 2px;
}

.row-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.row-hint {
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted);
}

.automation-toggle {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  margin-top: 1px;
  cursor: pointer;
}

.automation-toggle-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;

  &:focus-visible + .automation-toggle-track {
    outline: 2px solid var(--accent-primary);
    outline-offset: 2px;
  }

  &:checked + .automation-toggle-track {
    background: var(--accent-primary);
  }

  &:checked + .automation-toggle-track .automation-toggle-knob {
    transform: translateX(14px);
  }

  &:disabled + .automation-toggle-track {
    opacity: 0.6;
    cursor: default;
  }
}

.automation-toggle-track {
  display: inline-flex;
  align-items: center;
  width: 30px;
  height: 16px;
  padding: 2px;
  border-radius: 999px;
  background: var(--surface-border);
  transition: background 140ms ease;
}

.automation-toggle-knob {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--bg-elevated);
  box-shadow: 0 1px 2px rgb(0 0 0 / 24%);
  transition: transform 140ms ease;
}

.row-control {
  flex: 1;
  min-width: 0;
  max-width: 210px;
  display: flex;
  justify-content: flex-end;
  margin-left: auto;
}

.list-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
}

.list-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm-plus);
  color: var(--text-secondary);
}

.list-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex-shrink: 0;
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

.dialog-empty {
  margin: 0;
  padding: 18px 0;
  font-size: var(--text-sm-plus);
  color: var(--text-muted);
}

.list-add {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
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

/* 工作目录管理弹窗：布局与选择器弹窗保持一致 */
.dialog-overlay {
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(4px);
}

.dialog-card {
  display: flex;
  flex-direction: column;
  width: min(560px, 100%);
  max-height: min(560px, 80vh);
  border: 1px solid color-mix(in srgb, var(--text-primary) 12%, transparent);
  border-radius: 16px;
  background: var(--bg-elevated);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  padding: 18px 20px 12px;
}

.dialog-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.dialog-close {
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

.dialog-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  @include scrollbar-overlay;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 0 20px 16px;
}

.dialog-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  gap: 10px;
  padding: 12px 20px;
  border-top: 1px solid var(--surface-border);
}

.dialog-footer .footer-count {
  font-size: var(--text-sm);
  color: var(--text-muted);
}

.dialog-done {
  display: inline-flex;
  align-items: center;
  height: 30px;
  padding: 0 14px;
  border: 0;
  border-radius: 8px;
  background: var(--accent-primary);
  color: var(--text-accent-contrast, #fff);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease;

  &:hover {
    background: color-mix(in srgb, var(--accent-primary) 85%, #fff);
  }
}

.team-picker-enter-active,
.team-picker-leave-active {
  transition: opacity 140ms ease;
}

.team-picker-enter-from,
.team-picker-leave-to {
  opacity: 0;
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
