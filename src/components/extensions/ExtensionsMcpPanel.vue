<template>
  <div class="ext-panel">
    <header class="panel-header">
      <div>
        <h2 class="panel-title">{{ t('extensions.mcp.title') }}</h2>
        <p class="panel-desc">{{ t('extensions.mcp.description') }}</p>
      </div>
      <button class="primary-btn" @click="handleAdd">
        <Plus :size="14" />
        {{ t('extensions.mcp.addCustom') }}
      </button>
    </header>

    <div class="toolbar">
      <div class="search-box">
        <Search :size="14" />
        <input v-model="search" type="text" :placeholder="t('extensions.mcp.search')" />
      </div>
    </div>

    <div class="panel-scroll">
      <div v-if="mcpStore.loading" class="state-row">
        <Loader2 :size="16" class="spin" />
        <span>{{ t('extensions.common.loading') }}</span>
      </div>

      <template v-else>
        <section v-if="builtinItems.length" class="card-section">
          <div class="section-title">
            <span>{{ t('extensions.mcp.builtin') }}</span>
            <span class="section-count">{{ builtinItems.length }}</span>
          </div>
          <div class="card-grid">
            <div
              v-for="item in builtinItems"
              :key="item.key"
              class="ext-card"
              @click="handleEditBuiltin(item.key)"
            >
              <div class="card-icon mcp-icon">
                <Plug :size="18" />
              </div>
              <div class="card-body">
                <div class="card-title-row">
                  <span class="card-name">{{ item.name }}</span>
                  <span class="badge verified"><BadgeCheck :size="11" /> {{ t('extensions.mcp.verified') }}</span>
                  <span class="local-tag">{{ t('extensions.mcp.localTag') }}</span>
                </div>
                <p class="card-desc">{{ item.description }}</p>
              </div>
              <button
                class="card-add-btn"
                :class="{ added: item.enabled }"
                :disabled="mcpStore.loading"
                @click.stop="toggleBuiltin(item.key, !item.enabled)"
              >
                <Check v-if="item.enabled" :size="12" />
                <Plus v-else :size="12" />
                {{ item.enabled ? t('extensions.mcp.installed') : t('extensions.common.add') }}
              </button>
            </div>
          </div>
        </section>

        <section v-if="customItems.length" class="card-section">
          <div class="section-title">
            <span>{{ t('extensions.mcp.custom') }}</span>
            <span class="section-count">{{ customItems.length }}</span>
          </div>
          <div class="card-grid">
            <div
              v-for="item in customItems"
              :key="item.name"
              class="ext-card"
              @click="handleEdit(item.name, item.server)"
            >
              <div class="card-icon mcp-icon">
                <Plug :size="18" />
              </div>
              <div class="card-body">
                <div class="card-title-row">
                  <span class="card-name">{{ item.name }}</span>
                  <span class="local-tag">{{ item.transport }}</span>
                </div>
                <p class="card-desc">{{ item.description }}</p>
              </div>
              <button
                class="card-add-btn"
                :class="{ added: item.enabled }"
                @click.stop="toggleCustom(item.name, !item.enabled)"
              >
                <Check v-if="item.enabled" :size="12" />
                {{ item.enabled ? t('extensions.mcp.installed') : t('extensions.mcp.install') }}
              </button>
            </div>
          </div>
        </section>

        <div v-if="!builtinItems.length && !customItems.length" class="empty-state">
          <Plug :size="32" />
          <p>{{ t('extensions.mcp.noServers') }}</p>
        </div>
      </template>
    </div>

    <McpServerEditor
      v-model:open="editorOpen"
      :name="editingName"
      :server="editingServer"
      @save="handleSave"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { Search, Plus, Loader2, Plug, BadgeCheck, Check } from 'lucide-vue-next'
import { useMcpStore, type MCPServer } from '@/stores/mcp'
import { useDialog } from '@/composables/useDialog'
import { BUILTIN_MCP_PRESETS } from '@/lib/builtinMcp'
import McpServerEditor from '@/components/mcp/McpServerEditor.vue'

const { t } = useI18n()
const mcpStore = useMcpStore()
const { showAlert } = useDialog()

const search = ref('')
const editorOpen = ref(false)
const editingName = ref<string | undefined>()
const editingServer = ref<MCPServer | undefined>()

const query = computed(() => search.value.trim().toLowerCase())

const builtinItems = computed(() =>
  BUILTIN_MCP_PRESETS
    .map(preset => {
      const server = mcpStore.servers[preset.key]
      return {
        key: preset.key,
        name: preset.name,
        description: preset.description,
        enabled: server ? server.enabled !== false : false,
      }
    })
    .filter(item => !query.value || item.name.toLowerCase().includes(query.value) || item.description.toLowerCase().includes(query.value)),
)

const customItems = computed(() =>
  mcpStore.serverList
    .filter(server => server._source !== 'builtin' && server._source !== 'claude.json')
    .map(server => ({
      name: server.name,
      server,
      enabled: server.enabled !== false,
      transport: server.type || server._source || 'stdio',
      description: server.type === 'http' || server.type === 'sse'
        ? (server.url || '')
        : [server.command, ...(server.args || [])].join(' '),
    }))
    .filter(item => !query.value || item.name.toLowerCase().includes(query.value) || item.description.toLowerCase().includes(query.value)),
)

async function toggleBuiltin(key: string, enabled: boolean) {
  try {
    await mcpStore.toggleServerEnabled(key, enabled)
    if (enabled) void mcpStore.probeServer(key)
  } catch (err) {
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

async function toggleCustom(name: string, enabled: boolean) {
  try {
    await mcpStore.toggleServerEnabled(name, enabled)
  } catch (err) {
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

function handleAdd() {
  editingName.value = undefined
  editingServer.value = undefined
  editorOpen.value = true
}

function handleEdit(name: string, server: MCPServer) {
  editingName.value = name
  editingServer.value = server
  editorOpen.value = true
}

function handleEditBuiltin(key: string) {
  const server = mcpStore.servers[key]
  if (server) handleEdit(key, server)
}

async function handleSave(name: string, server: Omit<MCPServer, 'id' | 'name'>) {
  try {
    if (editingName.value && editingName.value !== name) {
      await mcpStore.updateServer(name, server, editingName.value)
    } else if (editingName.value) {
      await mcpStore.updateServer(name, server)
    } else {
      await mcpStore.addServer(name, server)
    }
    editorOpen.value = false
  } catch (err) {
    await showAlert(err instanceof Error ? err.message : String(err))
  }
}

onMounted(() => {
  void mcpStore.fetchServers()
  void mcpStore.fetchActiveMcpNames?.()
})
</script>

<style scoped lang="scss">
@use './extensions-shared' as *;

.mcp-icon {
  background: var(--info-glow);
  color: var(--info);
}

.local-tag {
  padding: 1px 6px;
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  flex-shrink: 0;
}

.card-add-btn.added {
  border-color: transparent;
  background: transparent;
  color: var(--success);
}
</style>
