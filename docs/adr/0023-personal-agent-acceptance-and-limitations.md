# PA-27 端到端验收、迁移演练与文档定稿

## Status

Accepted（2026-12-06）。关闭 issue #156，PA-01 至 PA-27 全部交付。

## Context

PA-27 是个人助手团队的收口 ticket，要求：
1. 迁移演练：旧数据导入成功，失败路径可复现且拒绝启动。
2. 同目录并发冲突：有提示与归属记录，不自动 reset。
3. 全链路 demo 可重复执行并留下记录。
4. Spec / ADR / CONTEXT / ticket 地图无相互矛盾。
5. 文档列出已知限制与后续项。

端到端验收测试位于 `electron/team/__tests__/e2e-acceptance.test.ts`，共 13 个用例，全部通过。

## 验收结果

### 1. 迁移演练

| 场景 | 测试用例 | 结果 |
| --- | --- | --- |
| 正常导入 + 只读备份 | `imports legacy data successfully and preserves a read-only backup` | ✅ |
| 损坏数据拒绝启动 + 旧目录保留 | `rejects startup when legacy data is corrupt and preserves old directory` | ✅ |
| 幂等：第二次启动跳过已导入项目 | `is idempotent: second startup skips already-imported projects` | ✅ |
| schema 版本超前拒绝启动 | `refuses to start when schema version is ahead of the build` | ✅ |

### 2. 全链路 demo

`runs the full chain` 用例一次性覆盖完整链路：

**建队友 → DM 消息落库与分页 → 邮箱交接（Router 抄送） → 频道创建 + @ 消息 → 频道侧边栏投影 → 工作流定义与手动运行（步骤产出传递） → 事件触发工作流（channel_mention → Run）**

### 3. 防护机制验证

| 场景 | 测试用例 | 结果 |
| --- | --- | --- |
| 邮箱接力轮次上限阻断 | `blocks relay when depth exceeds the limit and notifies Router` | ✅ |
| 审批步骤无限等待 | `pauses at approval step and does not auto-advance` | ✅ |
| 事件触发幂等去重 | `skips duplicate events (idempotency)` | ✅ |
| 触发链深度上限 | `blocks trigger chain exceeding max depth` | ✅ |

### 4. 文档一致性

代码常量与 ADR/spec 声明对齐：

| 常量 | 值 | 来源 |
| --- | --- | --- |
| `TEAM_MAILBOX_RELAY_LIMIT` | 6 | ADR 0021 §6、Spec D |
| `TEAM_GROUP_MAX_DEPTH` | 3 | 实现选择（spec 要求「可嵌套」） |
| `ROUTER_TEAMMATE_ID` | `'router'` | ADR 0021 §3 |
| `TEAM_WORKFLOW_TRIGGER_DEFAULT_MAX_DEPTH` | 5 | ADR 0021 §26 |

## 已知限制与后续项

### 已知限制

1. **同目录并发写冲突**：全局并行 + 允许冲突意味着不能承诺同目录改动不丢。缓解三条：派工时告知同目录还有谁在跑、写文件台账归属改动、不自动 reset/stash。这是用户明确选择的 trade-off（ADR 0021 §8, §30）。

2. **迁移不可逆**：旧数据只有导入前的那份只读副本可以回退；导入后的新写入无法回到文件格式（ADR 0022 Consequences）。

3. **消息永久保留**：本地 SQLite 不做自动清理，只做分页与虚拟滚动。归档与压缩留到后续（ADR 0021 §56）。

4. **better-sqlite3 同步 API**：长查询会阻塞主进程；所有报表型查询必须分页，且不得在引擎事件回调里执行大查询（ADR 0022 Consequences）。

5. **Router 只读工具白名单**：这是对现有「零工具 + 拒绝一切工具请求」边界的修改，需要显式只读白名单、对白名单外请求继续拒绝（ADR 0021 §23, §48）。

6. **队友配置 spawn 期冻结**：修改队友的模型/指令只对下一次执行生效；UI 必须如实呈现，不能假装热切换（ADR 0021 Consequences）。

7. **单团队**：MVP 单团队，不做多团队切换、账号、邀请与服务端同步（Spec Out of Scope）。

8. **DM 按需 spawn**：首次发消息才起引擎进程；空闲后停进程但保留上下文，下次 resume（ADR 0021 §11）。

### 后续项（不在本批 ticket 范围内）

- 消息归档压缩与 `VACUUM` 时机
- 频道任务/摘要表
- 全文检索服务
- 移动端、Web 客户端与手机通知
- 多团队切换与远程成员
- 工作流的可视化画布编辑器（MVP 为线性步骤编辑器）
- 队友模板市场与分享
- 文件级锁、自动合并、冲突自动解决

## 三套「多步骤」概念的边界（维护纪律）

| 概念 | 特征 | 边界 |
| --- | --- | --- |
| **Workflow** | 顺序步骤 + 输出传递 + 审批 | 可复用、持久定义、Run→Ticket |
| **Orchestration Graph** | trigger-only DAG、边不传数据 | 一次性画布、手动运行 |
| **Ticket / Assignment** | 授权单元 + 多代执行 | 无人值守、审计链 |

三者长期靠术语表维持纪律，不得互相合并。
