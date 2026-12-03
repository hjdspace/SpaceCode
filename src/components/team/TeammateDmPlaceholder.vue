<template>
  <div class="teammate-dm-placeholder" :data-testid="`teammate-dm-${teammateId}`">
    <div class="placeholder-card">
      <TeammateAvatar
        v-if="teammate"
        :seed="teammate.avatarSeed"
        :hue="teammate.avatarHue"
        :color="teammate.avatarColor"
        :url="teammate.avatarUrl"
        :size="64"
        :label="teammate.name"
      />
      <div class="placeholder-identity">
        <div class="placeholder-name" dir="auto">{{ teammate?.name ?? t('team.navTitle') }}</div>
        <div v-if="teammate" class="placeholder-sub">
          <span v-if="teammate.title" class="role-chip" dir="auto">{{ teammate.title }}</span>
          <span class="model-chip">
            <span class="dot" aria-hidden="true"></span>
            {{ teammate.model }}
          </span>
        </div>
      </div>
      <div class="placeholder-copy">
        <h3>{{ t('team.dmPlaceholderTitle') }}</h3>
        <p>{{ teammate ? t('team.dmPlaceholderDesc', { name: teammate.name }) : t('team.sidebarEmpty') }}</p>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTeamStore } from '@/stores/team'
import TeammateAvatar from './TeammateAvatar.vue'

const props = defineProps<{
  teammateId: string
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
}

.placeholder-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  max-width: 420px;
  text-align: center;
}

.placeholder-identity {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

.placeholder-name {
  font-size: 17px;
  font-weight: 650;
  color: var(--text-primary);
}

.placeholder-sub {
  display: flex;
  align-items: center;
  gap: 8px;
}

.role-chip {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-secondary);
  background: var(--surface-glass);
  border: 1px solid var(--surface-border);
  padding: 2px 8px;
  border-radius: var(--radius-full);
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
  margin-top: 8px;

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
</style>
