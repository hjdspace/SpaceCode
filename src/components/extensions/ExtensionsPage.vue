<template>
  <div class="extensions-page">
    <aside class="extensions-nav">
      <div class="nav-header">
        <button class="back-btn" :title="t('extensions.backToChat')" @click="handleClose">
          <ArrowLeft :size="16" />
        </button>
        <div class="nav-title">
          <h1>{{ t('extensions.title') }}</h1>
          <p>{{ t('extensions.subtitle') }}</p>
        </div>
      </div>
      <nav class="nav-list">
        <button
          v-for="cat in categories"
          :key="cat.id"
          class="nav-item"
          :class="{ active: appStore.extensionsCategory === cat.id }"
          @click="appStore.extensionsCategory = cat.id"
        >
          <component :is="cat.icon" :size="15" />
          <span>{{ t(cat.labelKey) }}</span>
        </button>
      </nav>
    </aside>

    <main class="extensions-main">
      <!-- KeepAlive: 切换分类不卸载面板，避免每次回到技能库/MCP/插件都重新扫描/请求 -->
      <KeepAlive>
        <component :is="activePanel" />
      </KeepAlive>
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, type Component } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowLeft, Zap, Plug, Cpu, Package } from 'lucide-vue-next'
import { useAppStore, type ExtensionsCategory } from '@/stores/app'
import ExtensionsSkillsPanel from './ExtensionsSkillsPanel.vue'
import ExtensionsMcpPanel from './ExtensionsMcpPanel.vue'
import ExtensionsAgentsPanel from './ExtensionsAgentsPanel.vue'
import ExtensionsPluginsPanel from './ExtensionsPluginsPanel.vue'

const { t } = useI18n()
const appStore = useAppStore()

const categories: Array<{ id: ExtensionsCategory; icon: typeof Zap; labelKey: string }> = [
  { id: 'skills', icon: Zap, labelKey: 'extensions.nav.skills' },
  { id: 'mcp', icon: Plug, labelKey: 'extensions.nav.mcp' },
  { id: 'agents', icon: Cpu, labelKey: 'extensions.nav.agents' },
  { id: 'plugins', icon: Package, labelKey: 'extensions.nav.plugins' },
]

const panels: Record<ExtensionsCategory, Component> = {
  skills: ExtensionsSkillsPanel,
  mcp: ExtensionsMcpPanel,
  agents: ExtensionsAgentsPanel,
  plugins: ExtensionsPluginsPanel,
}

const activePanel = computed(() => panels[appStore.extensionsCategory])

function handleClose() {
  appStore.closeExtensions()
}
</script>

<style scoped lang="scss">
.extensions-page {
  display: flex;
  height: 100%;
  min-height: 0;
  background: var(--bg-primary);
  color: var(--text-primary);
}

.extensions-nav {
  width: 196px;
  flex-shrink: 0;
  border-right: 1px solid var(--border-default);
  background: var(--bg-secondary);
  padding: 18px 12px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.nav-header {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.back-btn {
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: background 0.15s, color 0.15s;

  &:hover {
    background: var(--bg-hover);
    color: var(--text-primary);
  }
}

.nav-title {
  min-width: 0;

  h1 {
    margin: 2px 0 0;
    font-size: var(--text-lg);
    font-weight: 600;
  }

  p {
    margin: 4px 0 0;
    font-size: var(--text-2xs);
    line-height: 1.4;
    color: var(--text-muted);
  }
}

.nav-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.nav-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-md);
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: background 0.15s, color 0.15s;

  &:hover {
    background: var(--bg-hover);
    color: var(--text-primary);
  }

  &.active {
    background: var(--bg-elevated);
    color: var(--text-primary);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
  }
}

.extensions-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
