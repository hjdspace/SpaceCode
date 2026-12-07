<template>
  <div class="agent-window">
    <TeammateDmView :teammate-id="teammateId" />
  </div>
</template>

<script setup lang="ts">
import { onMounted } from 'vue'
import { useAppStore } from '@/stores/app'
import { useTeamStore } from '@/stores/team'
import TeammateDmView from '../team/TeammateDmView.vue'

const props = defineProps<{ teammateId: string }>()

const appStore = useAppStore()
const teamStore = useTeamStore()

onMounted(async () => {
  // 独立窗口没有 tab 栏：把活动 tab 指向该助手，未读清零与「前台」判定才有依据。
  appStore.activeCenterTab = `teammate-${props.teammateId}`
  await teamStore.ensureLoaded()
})
</script>

<style scoped lang="scss">
.agent-window {
  display: flex;
  flex-direction: column;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  background: var(--bg-primary);
}
</style>
