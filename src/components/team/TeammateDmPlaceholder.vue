<template>
  <div class="teammate-dm-placeholder" :data-testid="`teammate-dm-${teammateId}`">
    <div class="placeholder-card">
      <TeammateAvatar
        v-if="teammate"
        :seed="teammate.avatarSeed"
        :hue="teammate.avatarHue"
        :color="teammate.avatarColor"
        :url="teammate.avatarUrl"
        :shape="teammate.avatarShape"
        :face="teammate.avatarFace"
        :size="96"
        :label="teammate.name"
      />
      <div class="placeholder-identity">
        <div class="placeholder-name" dir="auto">{{ teammate?.name ?? t('team.navTitle') }}</div>
        <p v-if="teammate?.title" class="placeholder-role" dir="auto">{{ teammate.title }}</p>
        <div v-if="teammate" class="model-chip">
          <span class="dot" aria-hidden="true"></span>
          {{ teammate.model }}
        </div>
      </div>
      <div class="placeholder-copy">
        <h3>{{ t('team.dmPlaceholderTitle') }}</h3>
        <p>{{ teammate ? t('team.dmPlaceholderDesc', { name: teammate.name }) : t('team.sidebarEmpty') }}</p>
      </div>
      <div v-if="teammate" class="quick-starts">
        <button type="button" @click="emit('select', t('team.dmQuickStartPlan'))">
          {{ t('team.dmQuickStartPlan') }}
        </button>
        <button type="button" @click="emit('select', t('team.dmQuickStartReview'))">
          {{ t('team.dmQuickStartReview') }}
        </button>
        <button type="button" @click="emit('select', t('team.dmQuickStartAsk'))">
          {{ t('team.dmQuickStartAsk') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * DM 就绪空态卡（PA-05 #134 落壳，PA-08 #137 升格为空态）：
 * 消息流为空时由 TeammateDmView 展示 —— 身份（头像/名字/角色/模型）+
 * 「已就绪」文案（OpenBot AgentChatEmptyState 式）。首条消息才 spawn 引擎。
 */
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTeamStore } from '@/stores/team'
import TeammateAvatar from './TeammateAvatar.vue'

const props = defineProps<{
  teammateId: string
}>()
const emit = defineEmits<{
  select: [prompt: string]
}>()

const { t } = useI18n()
const teamStore = useTeamStore()

/** 投影可能晚于 tab 打开到达；找不到队友时退化为通用占位。 */
const teammate = computed(() => teamStore.teammateById(props.teammateId))

onMounted(() => {
  void teamStore.ensureLoaded()
})
</script>

<style scoped lang="scss">
.teammate-dm-placeholder {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow-y: auto;
  padding: 24px;
  @include scrollbar-thin;
}

.placeholder-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  max-width: 460px;
  padding: 32px 24px;
  border-radius: var(--radius-lg, var(--radius-md));
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  text-align: center;
}

.placeholder-identity {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.placeholder-name {
  font-size: 18px;
  font-weight: 650;
  color: var(--text-primary);
}

.placeholder-role {
  margin: 0;
  max-width: 340px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}

.model-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--text-secondary);
  background: var(--surface-glass);
  border: 1px solid var(--surface-border);
  padding: 2px 8px;
  border-radius: var(--radius-full);

  .dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--accent-primary);
  }
}

.placeholder-copy {
  margin-top: 4px;
  padding-top: 16px;
  border-top: 1px solid var(--border-subtle);
  max-width: 360px;

  h3 {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
  }

  p {
    margin-top: 6px;
    font-size: 12.5px;
    line-height: 1.6;
    color: var(--text-muted);
  }
}

.quick-starts {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 2px;

  button {
    padding: 7px 11px;
    border: 1px solid var(--surface-border);
    border-radius: var(--radius-full);
    background: var(--surface-glass);
    color: var(--text-secondary);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
    transition: color var(--transition-fast), border-color var(--transition-fast), background var(--transition-fast);

    &:hover {
      border-color: var(--accent-primary);
      background: var(--surface-glass-hover);
      color: var(--text-primary);
    }
  }
}
</style>
