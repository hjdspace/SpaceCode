<template>
  <TeamTransferDialog :visible="visible" :title="t('team.transfer.importTitle')" @cancel="emit('cancel')">
    <!-- 第一步：选择文件 → 读取预览 -->
    <template v-if="phase === 'idle' || phase === 'reading'">
      <section class="team-transfer-section">
        <div class="section-heading">
          <h4>{{ t('team.transfer.pickFile') }}</h4>
          <span v-if="preview" class="section-aside">
            {{ t('team.transfer.sourceLabel', { version: preview.appVersion }) }}
          </span>
        </div>
        <p class="team-transfer-row-meta">{{ t('team.transfer.pickFileHint') }}</p>
        <div class="team-transfer-actions">
          <button
            type="button"
            class="btn-primary"
            :disabled="phase === 'reading'"
            data-testid="transfer-import-choose"
            @click="choose"
          >
            <Loader2 v-if="phase === 'reading'" :size="14" class="spin" aria-hidden="true" />
            <Upload v-else :size="14" aria-hidden="true" />
            {{ phase === 'reading' ? t('team.transfer.reading') : t('team.transfer.chooseFile') }}
          </button>
        </div>
      </section>
    </template>

    <!-- 第二步：预览清单 → 勾选 → 应用 -->
    <template v-else-if="phase === 'review' && preview">
      <section class="team-transfer-section">
        <div class="section-heading">
          <h4>{{ t('team.transfer.containsAgents') }}</h4>
          <span class="section-aside">
            {{ t('team.transfer.selectedCount', { selected: selectedKeys.length, total: preview.agents.length }) }}
          </span>
        </div>
        <div class="team-transfer-rows" data-testid="transfer-import-list">
          <label
            v-for="agent in preview.agents"
            :key="agent.key"
            class="team-transfer-row"
            :for="`import-${agent.key}`"
          >
            <input
              :id="`import-${agent.key}`"
              type="checkbox"
              :checked="selectedKeys.includes(agent.key)"
              :data-testid="`import-check-${agent.key}`"
              @change="toggle(agent.key)"
            />
            <span class="team-transfer-row-copy">
              <span class="team-transfer-row-title">
                {{ agent.name }}
                <span v-if="agent.nameExists" class="team-transfer-chip">
                  {{ t('team.transfer.nameExists') }}
                </span>
                <span v-if="agent.permissionClamped" class="team-transfer-chip warn">
                  {{ t('team.transfer.permissionClampedChip') }}
                </span>
                <span v-if="agent.automationDisabled" class="team-transfer-chip warn">
                  {{ t('team.transfer.automationOffChip') }}
                </span>
              </span>
              <span class="team-transfer-row-meta">
                {{ t('team.transfer.agentSummary', { skills: agent.skillCount, memories: agent.memoryCount }) }}
              </span>
            </span>
          </label>
        </div>
      </section>

      <section v-if="preview.channels.length > 0" class="team-transfer-section">
        <div class="section-heading">
          <h4>{{ t('team.transfer.containsChannels') }}</h4>
        </div>
        <div class="team-transfer-rows" data-testid="transfer-import-channels">
          <div v-for="channel in preview.channels" :key="channel.key" class="team-transfer-row">
            <Hash :size="13" aria-hidden="true" class="channel-icon" />
            <span class="team-transfer-row-copy">
              <span class="team-transfer-row-title">{{ channel.name }}</span>
              <span class="team-transfer-row-meta">
                {{ t('team.transfer.channelMembers', { count: channel.members.length }) }}
              </span>
            </span>
          </div>
        </div>
      </section>

      <label v-if="preview.hasSettings" class="settings-toggle" data-testid="transfer-import-settings">
        <input
          v-model="includeSettings"
          type="checkbox"
        />
        <span class="team-transfer-row-copy">
          <span class="team-transfer-row-title">{{ t('team.transfer.includeSettings') }}</span>
          <span class="team-transfer-row-meta">{{ t('team.transfer.includeSettingsHint') }}</span>
        </span>
      </label>

      <div
        v-if="preview.warnings.length > 0"
        class="team-transfer-warnings"
        data-testid="transfer-import-warnings"
      >
        <TriangleAlert :size="14" class="warn-icon" aria-hidden="true" />
        <ul>
          <li v-for="(warning, index) in preview.warnings" :key="index">
            {{ t(warning.key, warning.params) }}
          </li>
        </ul>
      </div>

      <div class="team-transfer-actions">
        <button type="button" class="btn-ghost" :disabled="applying" @click="emit('cancel')">
          {{ t('common.cancel') }}
        </button>
        <button
          type="button"
          class="btn-primary"
          :disabled="selectedKeys.length === 0 || applying"
          data-testid="transfer-import-submit"
          @click="apply"
        >
          {{ applying ? t('team.transfer.applying') : t('team.transfer.applyAction', { count: selectedKeys.length }) }}
        </button>
      </div>
    </template>

    <!-- 第三步：应用结果逐项报告 -->
    <template v-else-if="phase === 'done' && result">
      <div class="transfer-done">
        <CircleCheck :size="18" class="done-icon" aria-hidden="true" />
        <p class="done-title">{{ t('team.transfer.importedCount', { count: result.imported.length }) }}</p>
      </div>

      <section v-if="result.imported.length > 0" class="team-transfer-section">
        <div class="section-heading">
          <h4>{{ t('team.transfer.importedAgents') }}</h4>
        </div>
        <div class="team-transfer-rows" data-testid="transfer-import-result">
          <div v-for="teammate in result.imported" :key="teammate.id" class="team-transfer-row">
            <span class="team-transfer-row-copy">
              <span class="team-transfer-row-title">{{ teammate.name }}</span>
              <span v-if="teammate.title" class="team-transfer-row-meta">{{ teammate.title }}</span>
            </span>
          </div>
        </div>
      </section>

      <section v-if="result.skipped.length > 0" class="team-transfer-section">
        <div class="section-heading">
          <h4>{{ t('team.transfer.skippedAgents') }}</h4>
        </div>
        <div class="team-transfer-warnings" data-testid="transfer-import-skipped">
          <TriangleAlert :size="14" class="warn-icon" aria-hidden="true" />
          <ul>
            <li v-for="entry in result.skipped" :key="entry.key">
              {{ entry.name }}：{{ t(entry.reasonKey, entry.params) }}
            </li>
          </ul>
        </div>
      </section>

      <div
        v-if="result.warnings.length > 0"
        class="team-transfer-warnings"
        data-testid="transfer-import-result-warnings"
      >
        <TriangleAlert :size="14" class="warn-icon" aria-hidden="true" />
        <ul>
          <li v-for="(warning, index) in result.warnings" :key="index">
            {{ t(warning.key, warning.params) }}
          </li>
        </ul>
      </div>

      <div class="team-transfer-actions">
        <button type="button" class="btn-primary" data-testid="transfer-import-close" @click="emit('done')">
          {{ t('common.done') }}
        </button>
      </div>
    </template>

    <p v-if="errorText" class="transfer-error" role="alert" data-testid="transfer-import-error">{{ errorText }}</p>
  </TeamTransferDialog>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { CircleCheck, Hash, Loader2, TriangleAlert, Upload } from 'lucide-vue-next'
import TeamTransferDialog from './TeamTransferDialog.vue'
import { api } from '@/services/electronAPI'
import type {
  TeamTransferApplyResult,
  TeamTransferPreview,
} from '@/shared/channels/team'

const props = defineProps<{
  visible: boolean
}>()

const emit = defineEmits<{
  cancel: []
  done: []
}>()

const { t } = useI18n()

const phase = ref<'idle' | 'reading' | 'review' | 'done'>('idle')
const preview = ref<TeamTransferPreview | null>(null)
const selectedKeys = ref<string[]>([])
const includeSettings = ref(true)
const applying = ref(false)
const errorText = ref('')
const result = ref<TeamTransferApplyResult | null>(null)
/** 最近一次选择的文件路径；apply 时复用。 */
let chosenPath = ''

watch(
  () => props.visible,
  (open) => {
    if (open) {
      phase.value = 'idle'
      preview.value = null
      selectedKeys.value = []
      includeSettings.value = true
      errorText.value = ''
      result.value = null
      chosenPath = ''
    }
  },
)

async function choose(): Promise<void> {
  if (phase.value === 'reading') return
  phase.value = 'reading'
  errorText.value = ''
  try {
    const picked = await api.transferFile.openFile()
    if (!picked) {
      // 用户取消打开对话框：回到第一步，不报错
      phase.value = 'idle'
      return
    }
    chosenPath = picked.path
    const response = await api.team.command({ type: 'team.transfer.preview', path: picked.path })
    if (response.ok) {
      preview.value = response.value as TeamTransferPreview
      selectedKeys.value = preview.value.agents.map((agent) => agent.key)
      phase.value = 'review'
    } else {
      errorText.value = response.error.known
        ? t(response.error.i18nKey, response.error.params)
        : t('team.errors.unknown')
      phase.value = 'idle'
    }
  } catch {
    errorText.value = t('team.errors.unknown')
    phase.value = 'idle'
  }
}

function toggle(key: string): void {
  const index = selectedKeys.value.indexOf(key)
  if (index >= 0) selectedKeys.value.splice(index, 1)
  else selectedKeys.value.push(key)
}

async function apply(): Promise<void> {
  if (applying.value || selectedKeys.value.length === 0 || chosenPath === '') return
  applying.value = true
  errorText.value = ''
  try {
    const response = await api.team.command({
      type: 'team.transfer.apply',
      path: chosenPath,
      keys: selectedKeys.value,
      includeSettings: includeSettings.value,
    })
    if (response.ok) {
      result.value = response.value as TeamTransferApplyResult
      phase.value = 'done'
    } else {
      errorText.value = response.error.known
        ? t(response.error.i18nKey, response.error.params)
        : t('team.errors.unknown')
    }
  } catch {
    errorText.value = t('team.errors.unknown')
  } finally {
    applying.value = false
  }
}
</script>

<style scoped lang="scss">
.transfer-done {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 8px 2px;

  .done-icon {
    color: var(--success);
    flex-shrink: 0;
  }

  .done-title {
    margin: 0;
    font-size: 13.5px;
    font-weight: 600;
    color: var(--text-primary);
  }
}

.settings-toggle {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  cursor: pointer;
  margin-bottom: 4px;
}

.channel-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.warn-icon {
  color: var(--warning);
  flex-shrink: 0;
  margin-top: 2px;
}

.transfer-error {
  margin: 10px 0 0;
  font-size: 12.5px;
  color: var(--error);
}

.btn-primary,
.btn-ghost {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: var(--radius-sm);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
}

.btn-primary {
  border: none;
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

.btn-ghost {
  border: none;
  background: transparent;
  color: var(--text-secondary);

  &:hover:not(:disabled) {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.spin {
  animation: transfer-spin 1s linear infinite;
}

@keyframes transfer-spin {
  to { transform: rotate(360deg); }
}
</style>
