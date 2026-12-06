# 个人助手团队 · Ticket 地图

> 来源：`docs/prd/personal-agent.md`、`docs/adr/0021-personal-agent-teammates.md`、`docs/adr/0022-sqlite-source-of-truth.md`。
> 27 条 ticket 已发布到 GitHub Issues（`hjdspace/SpaceCode`，编号 #130–#156），全部带 `ready-for-agent` 标签。
> 冲突处理：issue 正文与 spec/ADR 冲突时，以 spec/ADR 为准，并在对应 issue 记录偏差。

## 开工硬约束

1. **先读源码，再改代码**。每条 issue 的「开工前必读」列出了 SpaceCode 现有模块与 OpenBot 参考路径；读完并确认接缝后才能动手。
2. **不得重新设计整体架构**。领域边界、授权模型、存储切换、UI 骨架已在 spec/ADR 定稿；实现中发现矛盾即时向用户提问确认，对齐架构；
3. **术语不得混用**。`TeamContext / teammateTranscripts / TeamStatusBar / TeammateTranscriptHeader` 是引擎原生 Agent Team（运行时子代理），本次的持久实体是 `Teammate`。两者类型、列表、IPC 前缀都不得合并。
4. **复用 Factory 基础设施**。`electron/factory/` 的 scheduler、worktree、events、atomic、agentEngineGateway、recovery 已解决并发与原子性；Workflow 执行器优先复用，不另起调度器。
5. **遵守每条 issue 的「本 ticket 不做」**。那是与其他 ticket 的职责边界，越界会造成重叠与返工。
6. `engine/` 视为只读；构建产物只读；敏感文件不提交。

## Ticket 清单

| # | Issue | 标题 | Blocked by | 阶段 |
|---|---|---|---|---|
| PA-01 | [#130](https://github.com/hjdspace/SpaceCode/issues/130) | SQLite 基础与迁移骨架 | 无 | 0 数据层 |
| PA-02 | [#131](https://github.com/hjdspace/SpaceCode/issues/131) | 旧数据一次性导入与失败拒绝启动 | #130 | 0 数据层 |
| PA-03 | [#132](https://github.com/hjdspace/SpaceCode/issues/132) | 团队服务门面与 IPC 契约骨架 | #130 | 0 数据层 |
| PA-04 | [#133](https://github.com/hjdspace/SpaceCode/issues/133) | Teammate 实体与模板快照导入 | #132 | 1 队友与侧边栏 |
| PA-05 | [#134](https://github.com/hjdspace/SpaceCode/issues/134) | 团队分区与队友行 | #133 | 1 队友与侧边栏 |
| PA-06 | [#135](https://github.com/hjdspace/SpaceCode/issues/135) | 团队分组：创建、嵌套、折叠、拖拽与持久化 | #134 | 1 队友与侧边栏 |
| PA-07 | [#136](https://github.com/hjdspace/SpaceCode/issues/136) | 队友删除：归档与工单交接 | #133、#134 | 1 队友与侧边栏 |
| PA-08 | [#137](https://github.com/hjdspace/SpaceCode/issues/137) | DM 线程：按需 spawn、空闲挂起与恢复 | #133 | 2 直接对话 |
| PA-09 | [#138](https://github.com/hjdspace/SpaceCode/issues/138) | DM 消息落 SQLite 与历史分页 | #130、#137 | 2 直接对话 |
| PA-10 | [#139](https://github.com/hjdspace/SpaceCode/issues/139) | Mailbox 投递、Router 抄送与轮次上限 | #132、#133 | 2 直接对话 |
| PA-11 | [#140](https://github.com/hjdspace/SpaceCode/issues/140) | 跨队友交接折叠块 UI | #138、#139 | 2 直接对话 |
| PA-12 | [#141](https://github.com/hjdspace/SpaceCode/issues/141) | 状态优先级与未读/等待徽标 | #134、#138 | 2 直接对话 |
| PA-13 | [#142](https://github.com/hjdspace/SpaceCode/issues/142) | 通知：仅等你与失败 | #141 | 2 直接对话 |
| PA-14 | [#143](https://github.com/hjdspace/SpaceCode/issues/143) | Router 只读工具面 | #132 | 3 Router 与工单 |
| PA-15 | [#144](https://github.com/hjdspace/SpaceCode/issues/144) | SuperAgentView 改造成 Router 的 DM | #134、#138、#143 | 3 Router 与工单 |
| PA-16 | [#145](https://github.com/hjdspace/SpaceCode/issues/145) | 单建单入口：只有 Router 能建 Ticket | #131、#144 | 3 Router 与工单 |
| PA-17 | [#146](https://github.com/hjdspace/SpaceCode/issues/146) | Channel 领域：消息、成员与已读 | #132 | 4 频道 |
| PA-18 | [#147](https://github.com/hjdspace/SpaceCode/issues/147) | 频道侧边栏行与成员堆叠 | #134、#146 | 4 频道 |
| PA-19 | [#148](https://github.com/hjdspace/SpaceCode/issues/148) | 频道会话视图与 @ 触发 | #138、#146、#147 | 4 频道 |
| PA-20 | [#149](https://github.com/hjdspace/SpaceCode/issues/149) | 频道内派任务与会话边界 | #145、#148 | 4 频道 |
| PA-21 | [#150](https://github.com/hjdspace/SpaceCode/issues/150) | Workflow 定义与步骤 CRUD | #132、#133 | 5 工作流 |
| PA-22 | [#151](https://github.com/hjdspace/SpaceCode/issues/151) | Workflow 执行器：顺序、传递、审批与 Run→Ticket | #137、#145、#150 | 5 工作流 |
| PA-23 | [#152](https://github.com/hjdspace/SpaceCode/issues/152) | 工作流运行 UI：进度、产出、历史、停止/重试 | #144、#150、#151 | 5 工作流 |
| PA-24 | [#153](https://github.com/hjdspace/SpaceCode/issues/153) | 工作流定时触发 | #151 | 5 工作流 |
| PA-25 | [#154](https://github.com/hjdspace/SpaceCode/issues/154) | 事件触发四源与防自激 | #148、#151、#153 | 5 工作流 |
| PA-26 | [#155](https://github.com/hjdspace/SpaceCode/issues/155) | 全局收口：搜索、软上限、i18n、错误码与主题 | #135、#140、#141、#142、#147、#148、#149、#152、#154 | 6 收口 |
| PA-27 | [#156](https://github.com/hjdspace/SpaceCode/issues/156) | 端到端验收、迁移演练与文档定稿 | #155 | 6 收口 |

## 启动顺序（frontier）

同一行内的 ticket 可以并行；必须在上一行完成后开始下一行。

| 波次 | 可并行 tickets |
|---|---|
| 0 | PA-01 |
| 1 | PA-02、PA-03 |
| 2 | PA-04、PA-14、PA-17 |
| 3 | PA-05、PA-08、PA-10、PA-21 |
| 4 | PA-06、PA-07、PA-09、PA-18 |
| 5 | PA-11、PA-12、PA-15、PA-19 |
| 6 | PA-13、PA-16 |
| 7 | PA-20、PA-22 |
| 8 | PA-23、PA-24 |
| 9 | PA-25 |
| 10 | PA-26 |
| 11 | PA-27 |

> 波次由「最长依赖链」计算；若某项前置提前完成，允许提前启动，但不得跳过后置验收。

## 一致性检查结果

- [x] 27 条 issue 全部创建，编号连续 #130–#156，均带 `ready-for-agent`
- [x] 每条 issue 的 Blocked by 指向真实 issue 编号，无悬空引用
- [x] 依赖图无环；最长链为 PA-01 → 03 → 04 → 08 → 09 → 12 → 13 → 26 → 27
- [x] 每条 issue 含 OpenBot 源码参考路径与「先读源码再改代码」要求
- [x] 每条 issue 含「本 ticket 不做」，明确与相邻 ticket 的边界
- [x] Spec、ADR 0021/0022、CONTEXT 已补充「引擎原生 Agent Team 与持久 Teammate 的命名边界」与「Factory 基础设施复用」两节
- [x] UI 原型 `docs/prototypes/personal-agent-team.html` 已浏览器验收通过，作为 PA-05/11/18 的视觉基准
- [x] PA-27 负责在实现完成后再次核对文档与代码的一致性（见 `electron/team/__tests__/e2e-acceptance.test.ts` 的 documentation consistency 测试组）

## 已知风险（随 ticket 交付，不在某一条内单独解决）

1. 全局并行 + 同目录允许冲突：PA-27 必须验证提示、台账与不自动回滚三条防线。
2. 全量迁 SQLite 不可逆：PA-01/02 必须先完成备份与失败路径，再允许 PA-16 之后的数据切换。
3. Router 只读工具打破「零工具」边界：PA-14 必须交付显式白名单与审计，PA-15 才能迁移入口。
4. 事件触发与工作流组合可能自激：PA-25 必须与首个事件源同批交付去重与深度上限。
