<template>
  <div class="workflow-webhook-panel" data-testid="workflow-webhook-panel">
    <!-- 标题行 -->
    <div class="webhook-header">
      <h4 class="webhook-title">
        <Link2 :size="14" aria-hidden="true" />
        <span>{{ t('team.workflowWebhookTitle') }}</span>
      </h4>
    </div>

    <!-- 错误提示 -->
    <div v-if="store.webhookError" class="webhook-error" data-testid="webhook-error">
      <AlertCircle :size="13" aria-hidden="true" />
      <span>{{ t(store.webhookError.i18nKey, store.webhookError.params) }}</span>
      <button class="webhook-error-dismiss" @click="store.clearWebhookError()">
        <X :size="11" aria-hidden="true" />
      </button>
    </div>

    <!-- secret 一次性展示 -->
    <div v-if="store.webhookSecret" class="webhook-secret" data-testid="webhook-secret">
      <div class="secret-head">
        <KeyRound :size="13" aria-hidden="true" />
        <span class="secret-title">{{ t('team.workflowWebhookSecretTitle') }}</span>
      </div>
      <p class="secret-hint">{{ t('team.workflowWebhookSecretHint') }}</p>
      <div class="secret-value-row">
        <code class="secret-value" data-testid="webhook-secret-value">{{ store.webhookSecret }}</code>
        <button
          type="button"
          class="btn btn-secondary"
          data-testid="webhook-secret-copy"
          @click="copy(store.webhookSecret, 'secret')"
        >
          <Copy :size="11" aria-hidden="true" />
          <span>{{ copied === 'secret' ? t('team.workflowWebhookCopied') : t('team.workflowWebhookCopy') }}</span>
        </button>
      </div>
      <div class="form-actions">
        <button
          type="button"
          class="btn btn-primary"
          data-testid="webhook-secret-ack"
          @click="store.clearWebhookSecret()"
        >
          {{ t('team.workflowWebhookSecretSaved') }}
        </button>
      </div>
    </div>

    <!-- 未配置：生成入口 -->
    <div v-if="!store.webhook" class="webhook-empty" data-testid="webhook-empty">
      <p class="webhook-desc">{{ t('team.workflowWebhookDesc') }}</p>
      <button
        type="button"
        class="btn btn-primary"
        :disabled="store.webhookLoading"
        data-testid="webhook-create"
        @click="handleCreate"
      >
        <Plus :size="12" aria-hidden="true" />
        <span>{{ store.webhookLoading ? t('team.workflowWebhookCreating') : t('team.workflowWebhookCreate') }}</span>
      </button>
    </div>

    <!-- 已配置：URL + 轮换 / 撤销 -->
    <div v-else class="webhook-summary" data-testid="webhook-summary">
      <div class="summary-item">
        <span class="summary-label">{{ t('team.workflowWebhookUrl') }}</span>
        <div class="url-row">
          <code v-if="store.webhook.url" class="url-value" data-testid="webhook-url">{{ store.webhook.url }}</code>
          <span v-else class="url-pending">{{ t('team.workflowWebhookUrlPending') }}</span>
          <button
            v-if="store.webhook.url"
            type="button"
            class="btn btn-secondary"
            data-testid="webhook-url-copy"
            @click="copy(store.webhook.url)"
          >
            <Copy :size="11" aria-hidden="true" />
            <span>{{ copied === 'url' ? t('team.workflowWebhookCopied') : t('team.workflowWebhookCopy') }}</span>
          </button>
        </div>
      </div>

      <div class="summary-item">
        <span class="summary-label">{{ t('team.workflowWebhookCreatedAt') }}</span>
        <span class="summary-value">{{ formatTime(store.webhook.createdAt) }}</span>
      </div>

      <div class="form-actions">
        <button
          type="button"
          class="btn btn-secondary"
          :disabled="store.webhookLoading"
          data-testid="webhook-rotate"
          @click="handleRotate"
        >
          <RotateCw :size="12" aria-hidden="true" />
          <span>{{ t('team.workflowWebhookRotate') }}</span>
        </button>
        <button
          type="button"
          class="btn btn-danger"
          :disabled="store.webhookLoading"
          data-testid="webhook-remove"
          @click="handleRemove"
        >
          <Trash2 :size="12" aria-hidden="true" />
          <span>{{ t('team.workflowWebhookRemove') }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 工作流 Webhook 配置面板（#169）。
 *
 * 交互顺序对齐 OpenBot 的 routine 设置：
 * - 未配置时只有一个「生成 Webhook」入口；
 * - 生成后 URL 只读展示 + 复制，secret 只显示一次（关闭后无法再查看）；
 * - 轮换 secret 必须二次确认，旧 secret 立即失效；
 * - 撤销路由写墓碑，旧 URL 永久 404。
 */
import { onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Copy, KeyRound, Link2, Plus, RotateCw, Trash2, X } from 'lucide-vue-next'
import { useWorkflowRunStore } from '@/stores/workflowRun'

const props = defineProps<{
  workflowId: string
}>()

const { t } = useI18n()
const store = useWorkflowRunStore()

/** 复制反馈：'url' | 'secret' | null。 */
const copied = ref<'url' | 'secret' | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

async function copy(value: string | null, kind: 'url' | 'secret' = 'url'): Promise<void> {
  if (!value) return
  try {
    await navigator.clipboard.writeText(value)
    copied.value = kind
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copied.value = null
    }, 1500)
  } catch {
    // 剪贴板不可用（权限被拒）：保持原状，用户可手动选中复制。
  }
}

async function handleCreate(): Promise<void> {
  await store.createWebhook(props.workflowId)
}

async function handleRotate(): Promise<void> {
  if (!window.confirm(t('team.workflowWebhookRotateConfirm'))) return
  await store.rotateWebhook(props.workflowId)
}

async function handleRemove(): Promise<void> {
  if (!window.confirm(t('team.workflowWebhookRemoveConfirm'))) return
  await store.removeWebhook(props.workflowId)
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

onMounted(() => {
  if (props.workflowId) void store.loadWebhook(props.workflowId)
})

watch(() => props.workflowId, (id) => {
  if (!id) return
  store.clearWebhookSecret()
  store.clearWebhookError()
  void store.loadWebhook(id)
})
</script>

<style scoped lang="scss">
.workflow-webhook-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 0;
}

.webhook-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.webhook-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
}

.webhook-error {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--error) 8%, transparent);
  color: var(--error);
  font-size: 12px;
}

.webhook-error-dismiss {
  margin-left: auto;
  background: none;
  border: none;
  cursor: pointer;
  color: inherit;
  padding: 0;
  display: inline-flex;
  align-items: center;
}

.webhook-desc {
  margin: 0;
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.5;
}

.webhook-empty {
  display: flex;
  flex-direction: column;
  gap: 10px;
  align-items: flex-start;
}

// ── secret 展示 ──

.webhook-secret {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--accent-primary) 35%, transparent);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--accent-primary) 8%, transparent);
}

.secret-head {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--accent-primary);
  font-size: 12px;
  font-weight: 600;
}

.secret-hint {
  margin: 0;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.5;
}

.secret-value-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.secret-value {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  font-family: var(--font-mono, monospace);
  font-size: 11.5px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: var(--surface-glass);
  color: var(--text-primary);
  user-select: all;
}

// ── 摘要 ──

.webhook-summary {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.summary-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.summary-label {
  font-size: 10px;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.summary-value {
  font-size: 12px;
  color: var(--text-secondary);
}

.url-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.url-value {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  font-family: var(--font-mono, monospace);
  font-size: 11.5px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--surface-glass);
  color: var(--text-secondary);
  user-select: all;
}

.url-pending {
  font-size: 11.5px;
  color: var(--text-muted);
}

// ── 按钮 ──

.form-actions {
  display: flex;
  gap: 6px;
}

.btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  font-weight: 500;
  padding: 5px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  transition: background 0.15s;
  background: var(--surface-glass);
  color: var(--text-secondary);

  &:hover:not(:disabled) {
    background: color-mix(in srgb, var(--text-muted) 8%, var(--surface-glass));
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.btn-primary {
  background: color-mix(in srgb, var(--accent-primary) 15%, transparent);
  border-color: color-mix(in srgb, var(--accent-primary) 30%, transparent);
  color: var(--accent-primary);

  &:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent-primary) 25%, transparent);
  }
}

.btn-danger {
  color: var(--error);
  border-color: color-mix(in srgb, var(--error) 30%, transparent);

  &:hover:not(:disabled) {
    background: color-mix(in srgb, var(--error) 10%, transparent);
  }
}
</style>
