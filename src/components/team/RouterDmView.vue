<template>
  <!--
    Router DM 视图（PA-15 #144）。

    将 SuperAgentView 的全部内容迁入 Router 的 DM：
    - 工单卡（TicketTimelineEntry）
    - 执行队列
    - Attention 气泡
    - 健康/授权策略入口
    - 消息列表 + Composer（复用 Router 会话）

    与 SuperAgentView 的区别：这是 teammate-router tab 的内容，
    不再单独占用 'super-agent' 中心 tab。旧入口已移除。
  -->
  <SuperAgentView settings-entry-in-tab-bar />
</template>

<script setup lang="ts">
/**
 * RouterDmView 是 Router 的 DM 视图容器（PA-15 #144）。
 *
 * 当前阶段直接复用 SuperAgentView 的完整实现——SuperAgentView 的全部
 * 交互逻辑（工单卡、队列、Attention、健康、授权策略、消息列表、Composer）
 * 已经按 Router 会话接线，不需要重复实现。此组件存在的意义是：
 * 1. ChatPanel 按 teammate-router 路由到此视图（而非旧的 super-agent tab）；
 * 2. 后续可以独立于普通 SuperAgentView 演化（如移除不需要的空态等）。
 */
import SuperAgentView from '../superAgent/SuperAgentView.vue'
</script>
