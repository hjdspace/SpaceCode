# 团队与消息层全量迁 SQLite（取代超级代理的整状态快照 WAL）

## Status

Accepted（2026-12-02）。取代 `electron/superAgent/store.ts` 的整状态快照文件持久化。

## Context

现有 Super Agent 的持久化是 `<userData>/super-agent/projects/<projectKey>/` 下的 `state.json` + `events.jsonl`：**每条领域命令都把完整 Domain 状态作为一条事务追加进 WAL**，快照失败靠 seq 重放补齐。它服务于低频、单项目、以 Ticket 为中心的状态，简单且恢复语义已经被测试覆盖。

个人助手团队改变了数据形状：

- 频道与 DM 的消息是**高频、海量、需要分页、未读统计与检索**的，整状态快照会让每条消息都重写全部状态。
- 队友可跨项目绑定目录，**项目不再是顶层键**，无法沿用 per-project 目录。
- 团队、频道、工作流与 Ticket / Assignment 需要跨实体查询（谁在哪个频道说过什么、某次 Run 的步骤产出在哪）。

`better-sqlite3` 已在依赖中（技能库在用），OpenBot 也以本地 SQLite 为唯一真相源。

## Decision

1. **SQLite 成为团队域的唯一真相源**：Team / Teammate / Channel / Message / Workflow / WorkflowRun，以及既有的 Ticket / Assignment / Input / Report / Attention，全部落表。
2. **单一写者**：只有 Electron 主进程打开数据库写连接；WAL 模式；renderer 只通过 typed IPC 读投影、发命令，不接触数据库。
3. **一次性导入旧数据**：首次打开新库时，从现有 `state.json` / `events.jsonl` 导入；导入幂等，坏记录隔离进 quarantine，不静默丢弃。
4. **迁移前留一份只读副本**：在成功导入前不删除旧目录；迁移完成后旧目录可手动清理。这是对「迁移不可逆」的唯一保险。
5. **向前单行迁移**：schema 版本单调递增，遇到更高版本的库直接拒绝启动并提示升级，不尝试降级解释。
6. **恢复从表重放，不再依赖领域快照**：崩溃恢复的对账逻辑改为读表重建，`recovery.ts` 与相关测试随之下沉。
7. **快速写入不进主线程长事务**：导入与批量清理在服务启动前完成；运行期消息写入保持短事务，避免阻塞引擎事件循环。

## Alternatives considered

- **扩展现有文件式 store**：新增 team 目录 + `messages.jsonl` 追加写。零新依赖、风格一致，但分页、搜索、未读统计要手写，且会与已有的 `better-sqlite3` 形成两套存储习惯。
- **混合存储**：Ticket 留在快照 WAL，只有消息进 SQLite。改动最小，但跨实体查询（频道里引用的工单、Run 的步骤产出）要么做两套 join，要么在内存拼装。
- **SQLite 只作为缓存**：文件仍是真相源。保留了现有恢复路径，却把最贵的一致性问题留了下来。

## Consequences

- `store.ts`、`persistence.ts`、`recovery.ts` 以及一批恢复 / 迁移测试需要重写；这是本次改造最大的一块非 UI 工作量。
- 迁移不可逆。旧数据只有导入前的那份只读副本可以回退；导入后的新写入无法回到文件格式。
- 消息表会持续增长；保留策略、归档与 `VACUUM` 时机需要在实现阶段单独定，不能默认无限增长。
- `better-sqlite3` 是同步 API，长查询会阻塞主进程；所有报表型查询必须分页，且不得在引擎事件回调里执行大查询。
- 现有「先持久化事实，再广播」的提交顺序保持不变，只是提交点从 WAL 追加换成 SQLite 事务提交。
