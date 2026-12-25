/**
 * 团队域 SQLite schema 与向前迁移。
 *
 * 版本单调递增，迁移只前进不降级；每个迁移在同一个事务里执行并更新
 * `schema_version` 单行表。业务表按 ticket 地图分期加入：
 *  - v1（PA-01）：只建 `schema_version` 与最小 `teams`；
 *  - v2（PA-02）：旧 Super Agent 数据导入目标表与导入台账 / quarantine；
 *  - v3（PA-04）：持久 Teammate 实体；模板导入只复制字段，不保留引用；
 *  - v6（PA-07）：Assignment 归属队友 + 交接审计台账。
 *  - v9（PA-17）：Channel 领域：频道、成员、消息、已读位。
 *  - v17（#162）：消息队列持久化 deliveries（delivery 状态机）。
 *
 * 迁移 SQL 一律 `IF NOT EXISTS`，重复执行安全；真正的「只迁移一次」由
 * schema_version 水位保证。
 */
import type { Database as DatabaseType } from 'better-sqlite3'

export interface TeamMigration {
  version: number
  up: (db: DatabaseType) => void
}

const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS schema_version (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`

/**
 * PA-02 导入目标表：保留旧领域记录的完整快照（payload_json），同时把
 * 后续查询需要的字段平铺出来。旧 Worker 没有持久队友身份，全部归默认团队，
 * 不伪造历史队友（ADR 0021 §21）。
 */
const MIGRATION_V2 = `
CREATE TABLE IF NOT EXISTS legacy_imports (
  source_key TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  team_id TEXT NOT NULL,
  state_seq INTEGER NOT NULL,
  ticket_count INTEGER NOT NULL DEFAULT 0,
  assignment_count INTEGER NOT NULL DEFAULT 0,
  input_count INTEGER NOT NULL DEFAULT 0,
  report_count INTEGER NOT NULL DEFAULT 0,
  attention_count INTEGER NOT NULL DEFAULT 0,
  backup_path TEXT,
  imported_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS import_quarantine (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  project_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  raw TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  legacy_id TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_project ON tickets(project_key);

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  legacy_id TEXT NOT NULL,
  state TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assignments_ticket ON assignments(ticket_id);
CREATE INDEX IF NOT EXISTS idx_assignments_project ON assignments(project_key);

CREATE TABLE IF NOT EXISTS inputs (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  legacy_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inputs_ticket ON inputs(ticket_id);
CREATE INDEX IF NOT EXISTS idx_inputs_project ON inputs(project_key);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  legacy_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_ticket ON reports(ticket_id);
CREATE INDEX IF NOT EXISTS idx_reports_project ON reports(project_key);

CREATE TABLE IF NOT EXISTS attentions (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  legacy_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  asked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attentions_ticket ON attentions(ticket_id);
CREATE INDEX IF NOT EXISTS idx_attentions_project ON attentions(project_key);
`

/**
 * PA-04 持久 Teammate。列表字段（目录绑定 / 技能 / MCP）以 JSON 文本落库，
 * 读回时恢复成数组；模板导入只写入复制后的值，库里不保留模板引用。
 */
const MIGRATION_V3 = `
CREATE TABLE IF NOT EXISTS teammates (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'anthropic',
  model TEXT NOT NULL,
  reasoning_effort TEXT NOT NULL DEFAULT 'high',
  avatar_seed TEXT NOT NULL,
  avatar_hue INTEGER,
  avatar_color TEXT,
  avatar_url TEXT,
  directory_bindings_json TEXT NOT NULL DEFAULT '[]',
  skills_json TEXT NOT NULL DEFAULT '[]',
  mcp_servers_json TEXT NOT NULL DEFAULT '[]',
  permission_profile TEXT NOT NULL DEFAULT 'default',
  status TEXT NOT NULL DEFAULT 'idle',
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_teammates_team ON teammates(team_id, created_at);
`

/**
 * v4：队友头像支持显式挑选形状与表情（null = 沿用 seed 派生，旧数据天然兼容）。
 */
const MIGRATION_V4 = `
ALTER TABLE teammates ADD COLUMN avatar_shape TEXT;
ALTER TABLE teammates ADD COLUMN avatar_face TEXT;
`

/**
 * PA-06 侧边栏分组布局：每个团队一行版本化 JSON 快照。
 * 读取时做严格形状校验，损坏回退默认布局（version 信封在 snapshot_json 内）。
 */
const MIGRATION_V5 = `
CREATE TABLE IF NOT EXISTS team_layout (
  team_id TEXT PRIMARY KEY,
  snapshot_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`

/**
 * PA-07 工单交接：Assignment 可归属队友（NULL = 未归属，如旧导入的匿名执行）；
 * `assignment_transfers` 是只增不改的审计台账，记录每次归属转移（from/to/reason）。
 *
 * 注：ALTER TABLE 无法写 IF NOT EXISTS（SQLite 限制，同 v4）；
 * 重复执行的安全性由 schema_version 水位保证。
 */
const MIGRATION_V6 = `
ALTER TABLE assignments ADD COLUMN teammate_id TEXT;
CREATE TABLE IF NOT EXISTS assignment_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  from_teammate_id TEXT,
  to_teammate_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assignment_transfers_assignment ON assignment_transfers(assignment_id);
`

/**
 * PA-09 DM 消息。`conversations` 一行 = 一个队友的一条 DM 会话（会话 id
 * 由入口范围派生）；`messages` 的 payload_json 是渲染所需的完整 Message 投影
 * （工具卡 / 权限卡 / 时间线字段都在里面），UNIQUE(conversation_id, message_id)
 * 把流式收尾的重复写入变成 upsert —— 最终内容只落一份。seq 是单调递增的
 * 插入序号，作为分页锚点保证「按时间稳定、不重复不丢」。
 */
const MIGRATION_V7 = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  teammate_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(team_id, teammate_id)
);

CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  role TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(conversation_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, seq);
`

/**
 * PA-10 Mailbox 消息：队友之间的直接投递。Router 收到抄送记录。
 * relay_depth 追踪 @ 接力的深度，超过 TEAM_MAILBOX_RELAY_LIMIT 后停止并通知 Router。
 */
const MIGRATION_V8 = `
CREATE TABLE IF NOT EXISTS mailbox_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  from_teammate_id TEXT NOT NULL,
  to_teammate_id TEXT NOT NULL,
  body TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  expects_reply INTEGER NOT NULL DEFAULT 1,
  reply_to_message_id TEXT,
  copied_to_router INTEGER NOT NULL DEFAULT 0,
  relay_depth INTEGER NOT NULL DEFAULT 0,
  read_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(team_id, id)
);
CREATE INDEX IF NOT EXISTS idx_mailbox_recipient ON mailbox_messages(to_teammate_id, seq);
CREATE INDEX IF NOT EXISTS idx_mailbox_router_copy ON mailbox_messages(copied_to_router, seq);
`

/**
 * PA-20 频道任务：频道内可给队友指派任务，产生任务卡。
 * 任务有两条路径：轻运行（不建 Ticket）和升级 Router（关联 Ticket）。
 * 参考 OpenBot `0018-channels.ts` 的 projection_channel_tasks 设计。
 */
const MIGRATION_V10 = `
CREATE TABLE IF NOT EXISTS channel_tasks (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  assigner_id TEXT NOT NULL,
  assignee_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','assigned','running','completed','failed','cancelled')),
  path TEXT NOT NULL CHECK(path IN ('lightweight','escalate')),
  ticket_id TEXT,
  source_message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channel_tasks_channel ON channel_tasks(channel_id);
CREATE INDEX IF NOT EXISTS idx_channel_tasks_assignee ON channel_tasks(assignee_id, status);
CREATE INDEX IF NOT EXISTS idx_channel_tasks_ticket ON channel_tasks(ticket_id);
`

/**
 * PA-17 Channel 领域：频道、成员、消息、已读位四张表。
 *
 * 参考 OpenBot `0018-channels.ts` 的 projection 设计，适配 SpaceCode 的
 * schema_version 前进迁移模式。频道实体以 channel_json 存完整投影，
 * 消息用 seq 自增做分页锡点（与 messages 表的 seq 语义一致），
 * 已读位 (channel_id, member_id) 主键保证每成员每频道一行。
 */
const MIGRATION_V9 = `
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  channel_json TEXT NOT NULL CHECK(json_valid(channel_json)),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channels_team ON channels(team_id, created_at);

CREATE TABLE IF NOT EXISTS channel_members (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  member_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('human', 'agent')),
  added_at TEXT NOT NULL,
  PRIMARY KEY(channel_id, member_id)
);
CREATE INDEX IF NOT EXISTS channel_members_member ON channel_members(member_id);

CREATE TABLE IF NOT EXISTS channel_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  message_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_kind TEXT NOT NULL CHECK(author_kind IN ('human', 'agent', 'coordinator')),
  body TEXT NOT NULL,
  reply_to_message_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(channel_id, message_id)
);
CREATE INDEX IF NOT EXISTS channel_messages_sequence ON channel_messages(channel_id, seq);

CREATE TABLE IF NOT EXISTS channel_reads (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  member_id TEXT NOT NULL,
  through_sequence INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(channel_id, member_id)
);
`

/**
 * PA-21 Workflow 定义与步骤 CRUD。workflows 表存定义，workflow_steps 存线性步骤。
 * 步骤是 teammate 或 approval 类型；teammate 步骤可覆盖 model/provider。
 * 与编排图完全隔离：workflow 是顺序步骤且输出传递，编排图是 trigger-only 画布。
 */
const MIGRATION_V11 = `
CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active', 'paused')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflows_team ON workflows(team_id, created_at);

CREATE TABLE IF NOT EXISTS workflow_steps (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('teammate', 'approval')),
  teammate_id TEXT,
  model_override TEXT,
  provider_override TEXT,
  instruction TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workflow_id, position)
);
CREATE INDEX IF NOT EXISTS idx_workflow_steps_workflow ON workflow_steps(workflow_id, position);
`

/**
 * PA-22 Workflow Run：一次工作流运行的完整记录。
 *
 * - `workflow_runs` 存 Run 级状态与定义快照（snapshot_json 冻结启动时定义）。
 * - `workflow_run_steps` 存每个步骤的执行状态与产出。
 * - Run 与 Ticket 关联（一次 Run = 一张 Ticket）；每个 Step 关联一个 Assignment。
 * - 与编排图完全隔离；snapshot 在启动时写入，运行中编辑定义不影响在跑的 Run。
 */
const MIGRATION_V12 = `
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
  ticket_id TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','awaiting_approval','completed','stopped','failed')),
  current_step INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  fail_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_team ON workflow_runs(team_id, created_at);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow ON workflow_runs(workflow_id, created_at);

CREATE TABLE IF NOT EXISTS workflow_run_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('teammate', 'approval')),
  teammate_id TEXT,
  model_override TEXT,
  provider_override TEXT,
  instruction TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','completed','failed','skipped','awaiting_approval','approved','rejected')),
  output_summary TEXT,
  output_ref TEXT,
  assignment_id TEXT,
  approval_response TEXT,
  started_at TEXT,
  ended_at TEXT,
  fail_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, position)
);
CREATE INDEX IF NOT EXISTS idx_workflow_run_steps_run ON workflow_run_steps(run_id, position);
`

/**
 * PA-24 Workflow 定时触发。workflow_schedules 表存每个 workflow 的定时配置。
 * - cron 表达式（5 字段）+ 时区 + 错过策略
 * - enabled 控制启停（独立于 workflow.state=paused）
 * - last_fired_at / last_trigger 记录上次触发时间与来源
 * - missed_count / missed_until 记录累计错过数
 */
const MIGRATION_V13 = `
CREATE TABLE IF NOT EXISTS workflow_schedules (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  missed_policy TEXT NOT NULL DEFAULT 'skip' CHECK(missed_policy IN ('skip', 'run-once')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  last_fired_at TEXT,
  last_trigger TEXT,
  missed_count INTEGER NOT NULL DEFAULT 0,
  missed_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workflow_id)
);
CREATE INDEX IF NOT EXISTS idx_workflow_schedules_workflow ON workflow_schedules(workflow_id);
`

/**
 * PA-25 事件触发四源与防自激。
 *
 * `workflow_triggers` 存每个 workflow 的事件触发规则（四源之一）。
 * 每个 workflow 每种 source 只有一个 trigger（UNIQUE(workflow_id, source)）。
 * - source: channel_mention / run_completion / external_message / file_change
 * - pattern 字段按 source 语义不同（channel 名 / 外部来源 / 路径 glob）
 * - max_depth: 触发链深度上限（防止 Run→事件→Run→事件…自激循环）
 * - enabled: 独立于 workflow.state=paused
 *
 * `workflow_trigger_log` 是幂等去重日志，每个事件只处理一次。
 * - trigger_key 是事件的稳定幂等键（来自 dispatcher）
 * - source_run_id 记录触发源 Run（用于自激检查与链深度计算）
 * - chain_depth 记录当前触发链深度
 */
const MIGRATION_V14 = `
CREATE TABLE IF NOT EXISTS workflow_triggers (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK(source IN ('channel_mention', 'run_completion', 'external_message', 'file_change')),
  channel_pattern TEXT,
  external_source TEXT,
  path_pattern TEXT,
  max_depth INTEGER NOT NULL DEFAULT 5,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workflow_id, source)
);
CREATE INDEX IF NOT EXISTS idx_workflow_triggers_workflow ON workflow_triggers(workflow_id);
CREATE INDEX IF NOT EXISTS idx_workflow_triggers_source ON workflow_triggers(source, enabled);

CREATE TABLE IF NOT EXISTS workflow_trigger_log (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  source TEXT NOT NULL,
  source_run_id TEXT,
  chain_depth INTEGER NOT NULL DEFAULT 0,
  run_id TEXT,
  skipped INTEGER NOT NULL DEFAULT 0,
  skip_reason TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(trigger_key)
);
CREATE INDEX IF NOT EXISTS idx_workflow_trigger_log_workflow ON workflow_trigger_log(workflow_id, created_at);
CREATE INDEX IF NOT EXISTS idx_workflow_trigger_log_source_run ON workflow_trigger_log(source_run_id);
`

/**
 * v15：频道 DM 为同一队友使用独立会话 id。旧表的唯一约束
 * `UNIQUE(team_id, teammate_id)` 会拒绝第二个频道会话，导致 appendMessages
 * 返回 invalidCommand。保留数据并重建表，改为允许一个队友拥有多个会话。
 */
const MIGRATION_V15 = `
CREATE TABLE conversations_v15 (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  teammate_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO conversations_v15(id, team_id, teammate_id, created_at, updated_at)
  SELECT id, team_id, teammate_id, created_at, updated_at FROM conversations;
DROP TABLE conversations;
ALTER TABLE conversations_v15 RENAME TO conversations;
CREATE INDEX IF NOT EXISTS idx_conversations_team_teammate
  ON conversations(team_id, teammate_id);
`

/**
 * v16：DM 已读位（#161）。未读不再是渲染层 Map，而是由
 * `messages.seq > through_seq` 的 assistant 消息数推导；一个会话一行读位，
 * 多窗口共享同一读数。
 */
const MIGRATION_V16 = `
CREATE TABLE IF NOT EXISTS conversation_reads (
  conversation_id TEXT PRIMARY KEY,
  through_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`

/**
 * v17：消息队列持久化与崩溃恢复（#162）。
 *
 * `deliveries` 是一条用户消息从「按下发送」到「回合结束」的持久化投递：
 * SQLite 是唯一真相源（ADR 0022），渲染层的 pendingMessages 只是投影。
 * - 状态机 queued → starting → running → completed | failed | interrupted，以及
 *   queued → cancelled（用户取消）与 running/interrupted → queued（重入队），
 *   转换守卫在 deliveryState.ts，非法转换抛稳定错误而不是静默改状态。
 * - payload_json 携带发送所需的完整载荷（content / attachments / displayLabel /
 *   todoReferences），按 sessionId FIFO 排队（lane 字段为主聊天/侧任务/频道
 *   预留，本票只启用 'main'）。
 * - idempotency_key 把「按了发送但 IPC 没送达」的重放挡在门外：同一 key 只落一行。
 * - turn_uuid 是引擎转录里那条 user 消息的 uuid（发送成功后由宿主回填），
 *   启动恢复据此读转录判断 starting/running 的 delivery 到底完成没有。
 */
const MIGRATION_V17 = `
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  lane TEXT NOT NULL DEFAULT 'main',
  status TEXT NOT NULL CHECK(status IN ('queued','starting','running','completed','failed','interrupted','cancelled')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  position INTEGER,
  priority TEXT NOT NULL DEFAULT 'later' CHECK(priority IN ('now','later')),
  idempotency_key TEXT,
  turn_uuid TEXT,
  error TEXT,
  queued_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deliveries_session ON deliveries(session_id, queued_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_open ON deliveries(status, session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_idempotency
  ON deliveries(idempotency_key) WHERE idempotency_key IS NOT NULL;
`

/**
 * v18（#164）：频道编排下沉主进程。
 *
 * - `channel_tasks` 重建：状态换成 queued|running|waiting|paused|completed|failed|cancelled，
 *   补 parent/root 任务、revision、assignmentCount、执行会话、结果消息、归档位；
 *   旧的 pending/assigned 折叠进 queued（旧数据没有权威调度者）。
 * - `channel_task_receipts`：生命周期命令的 operation receipt，重试幂等。
 * - `channel_task_approvals`：频道回合里挂住的工具审批，原地回答后引擎继续。
 */
const MIGRATION_V18 = `
CREATE TABLE IF NOT EXISTS channel_tasks_v18 (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  assigner_id TEXT NOT NULL,
  assignee_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','running','waiting','paused','completed','failed','cancelled')),
  path TEXT NOT NULL CHECK(path IN ('lightweight','escalate')),
  ticket_id TEXT,
  request_message_id TEXT,
  parent_task_id TEXT,
  root_task_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  assignment_count INTEGER NOT NULL DEFAULT 1,
  execution_session_id TEXT,
  result_message_id TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO channel_tasks_v18(
  id, channel_id, title, body, assigner_id, assignee_id, state, path, ticket_id,
  request_message_id, parent_task_id, root_task_id, revision, assignment_count,
  execution_session_id, result_message_id, archived_at, created_at, updated_at
)
SELECT
  id, channel_id, title, body, assigner_id, assignee_id,
  CASE status
    WHEN 'pending' THEN 'queued'
    WHEN 'assigned' THEN 'queued'
    ELSE status
  END,
  path, ticket_id, source_message_id, NULL, id, 0, 1, NULL, NULL, NULL, created_at, updated_at
FROM channel_tasks;

DROP TABLE channel_tasks;
ALTER TABLE channel_tasks_v18 RENAME TO channel_tasks;

CREATE INDEX IF NOT EXISTS idx_channel_tasks_channel ON channel_tasks(channel_id);
CREATE INDEX IF NOT EXISTS idx_channel_tasks_assignee ON channel_tasks(assignee_id, state);
CREATE INDEX IF NOT EXISTS idx_channel_tasks_ticket ON channel_tasks(ticket_id);
CREATE INDEX IF NOT EXISTS idx_channel_tasks_root ON channel_tasks(root_task_id, state);

CREATE TABLE IF NOT EXISTS channel_task_receipts (
  operation_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  command TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK(json_valid(result_json)),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channel_task_receipts_channel ON channel_task_receipts(channel_id);

CREATE TABLE IF NOT EXISTS channel_task_approvals (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  tool_use_id TEXT,
  tool_name TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  state TEXT NOT NULL CHECK(state IN ('pending','allowed','denied')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE(session_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_task_approvals_channel
  ON channel_task_approvals(channel_id, state);
`

/**
 * v19（#165）：频道上下文包 —— 版本化摘要与成员事实指纹。
 *
 * - `channel_summaries`：版本的 (sequence, through_seq, source_message_ids)，
 *   摘要与转录互斥的边界由 through_seq 表达；同一频道 sequence 单调递增。
 * - `channel_context_state`：每个成员上一次拿到的频道事实指纹，
 *   事实没变时不再重发事实块。
 */
const MIGRATION_V19 = `
CREATE TABLE IF NOT EXISTS channel_summaries (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  sequence INTEGER NOT NULL,
  through_seq INTEGER NOT NULL,
  source_message_ids TEXT NOT NULL CHECK(json_valid(source_message_ids)),
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(channel_id, sequence)
);
CREATE INDEX IF NOT EXISTS idx_channel_summaries_channel
  ON channel_summaries(channel_id, sequence);

CREATE TABLE IF NOT EXISTS channel_context_state (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  member_id TEXT NOT NULL,
  facts_fingerprint TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(channel_id, member_id)
);
`

/**
 * v20（#167）：助手记忆两层制。
 *
 * - `agent_memories`：一条记忆属于一个队友（不按项目目录），origin 区分用户手写
 *   与后台整理；revision 是正文乐观并发版本。
 * - `agent_memory_selection`：inclusion（essential/searchable）独立成行，
 *   userControlled 记录「用户亲手改过」，后台 review 永不覆盖这类选择。
 * - FTS5 用 trigram 分词，中文子串也能命中；创建失败（SQLite 未编 FTS5）时
 *   降级为纯 LIKE，不阻断迁移。
 */
const MIGRATION_V20_TABLES = `
CREATE TABLE IF NOT EXISTS agent_memories (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  teammate_id TEXT NOT NULL,
  text TEXT NOT NULL,
  origin TEXT NOT NULL CHECK(origin IN ('manual','automatic')),
  source_turn_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_memories_teammate
  ON agent_memories(teammate_id, created_at);

CREATE TABLE IF NOT EXISTS agent_memory_selection (
  memory_id TEXT PRIMARY KEY REFERENCES agent_memories(id) ON DELETE CASCADE,
  inclusion TEXT NOT NULL CHECK(inclusion IN ('essential','searchable')),
  user_controlled INTEGER NOT NULL DEFAULT 0 CHECK(user_controlled IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_memory_selection_inclusion
  ON agent_memory_selection(inclusion);
`

const MIGRATION_V20_FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS agent_memories_fts USING fts5(
  memory_id UNINDEXED,
  text,
  tokenize='trigram'
);
`

const MIGRATION_V20 = { tables: MIGRATION_V20_TABLES, fts: MIGRATION_V20_FTS }

/**
 * v21（#168）：本地脚本 API。
 *
 * - `automation_agents`：每个队友一行开关与每小时配额；默认关闭，按队友开启。
 * - `automation_deliveries`：脚本投递（消息 / routine）的持久状态，
 *   `UNIQUE(team_id, teammate_id, client_message_id)` 承担 24h 幂等
 *   （重放返回同一行；不同队友用同一 clientMessageId 互不干扰）。
 * - `automation_pending`：脚本回合挂住的工具审批与提问，应答后写
 *   `responded_by`（automation）并标记 `resolved_at`；
 *   `owner_only` 标记脚本不得代答的项（计划批准一类）。
 */
const MIGRATION_V21 = `
CREATE TABLE IF NOT EXISTS automation_agents (
  teammate_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  runs_per_hour INTEGER NOT NULL DEFAULT 30,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_deliveries (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  teammate_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('message','routine')),
  status TEXT NOT NULL CHECK(status IN ('queued','running','waiting','completed','failed','cancelled')),
  client_message_id TEXT,
  routine_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload_json)),
  answer TEXT,
  error TEXT,
  session_id TEXT,
  run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(team_id, teammate_id, client_message_id)
);
CREATE INDEX IF NOT EXISTS idx_automation_deliveries_agent
  ON automation_deliveries(teammate_id, created_at);

CREATE TABLE IF NOT EXISTS automation_pending (
  request_id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  teammate_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('approval','prompt')),
  tool_name TEXT NOT NULL,
  tool_use_id TEXT,
  input_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(input_json)),
  owner_only INTEGER NOT NULL DEFAULT 0 CHECK(owner_only IN (0,1)),
  responded_by TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_pending_agent
  ON automation_pending(teammate_id, created_at);
CREATE INDEX IF NOT EXISTS idx_automation_pending_delivery
  ON automation_pending(delivery_id);
`

/**
 * v22（#169）：Webhook 触发 routine（workflow）。
 *
 * - `workflow_webhooks`：每条 workflow 至多一条路由；secret 以 safeStorage
 *   密文存储，创建/轮换时只回一次明文。
 * - `workflow_webhook_receipts`：投递幂等凭据，主键 `(route_id, delivery_id)`；
 *   与 Run 同事务写入，7 天后可清理（重复投递返回 200 且不产生第二次运行）。
 * - `workflow_webhook_tombstones`：撤销墓碑。删除 workflow / 撤销路由后
 *   路由行消失，但 routeId 永久记录在这里 —— 旧 URL 返回 404 且 id 不复用。
 * - `workflow_runs` 增加 trigger 与 trigger_ref：运行历史区分手动 / 定时 /
 *   事件 / webhook，并记录 webhook 投递 ID。
 */
const MIGRATION_V22 = `
CREATE TABLE IF NOT EXISTS workflow_webhooks (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workflow_id)
);
CREATE INDEX IF NOT EXISTS idx_workflow_webhooks_team ON workflow_webhooks(team_id);

CREATE TABLE IF NOT EXISTS workflow_webhook_receipts (
  route_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(route_id, delivery_id)
);
CREATE INDEX IF NOT EXISTS idx_workflow_webhook_receipts_created
  ON workflow_webhook_receipts(created_at);

CREATE TABLE IF NOT EXISTS workflow_webhook_tombstones (
  route_id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  revoked_at TEXT NOT NULL
);

ALTER TABLE workflow_runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE workflow_runs ADD COLUMN trigger_ref TEXT;
`

/**
 * v23（#170）：队友备用模型。
 *
 * 有序列表以 JSON 落库（provider / model / effort），读回时由
 * `parseBackupModelsJson` 容忍坏数据 —— 一条脏行只能丢掉它自己，不能让整个
 * 团队投影读不出来。
 */
const MIGRATION_V23 = `
ALTER TABLE teammates ADD COLUMN backup_models_json TEXT NOT NULL DEFAULT '[]';
`

/** v24: 工作流图定义。旧版线性步骤仍保留，供现有运行记录和执行器兼容。 */
const MIGRATION_V24 = `
ALTER TABLE workflows ADD COLUMN graph_json TEXT NOT NULL DEFAULT '{"nodes":[],"edges":[],"strokes":[]}';
`

/** v25: 工作流 Run 的图节点状态与产出。 */
const MIGRATION_V25 = `
CREATE TABLE IF NOT EXISTS workflow_run_nodes (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL,
  node_json TEXT NOT NULL CHECK(json_valid(node_json)),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','completed','failed','skipped','awaiting_approval','approved','rejected')),
  output_summary TEXT,
  output_ref TEXT,
  approval_response TEXT,
  started_at TEXT,
  ended_at TEXT,
  fail_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_workflow_run_nodes_run ON workflow_run_nodes(run_id, position);
`

/** v26: 队友头像换成动物；null 表示按 seed 派生。 */
const MIGRATION_V26 = `
ALTER TABLE teammates ADD COLUMN avatar_animal TEXT;
`

/** v27: 旧的几何形状/表情头像字段随 bloub 下线，一并删除。 */
const MIGRATION_V27 = `
ALTER TABLE teammates DROP COLUMN avatar_shape;
ALTER TABLE teammates DROP COLUMN avatar_face;
`

export const TEAM_MIGRATIONS: TeamMigration[] = [
  {
    version: 1,
    up: (db) => db.exec(MIGRATION_V1),
  },
  {
    version: 2,
    up: (db) => db.exec(MIGRATION_V2),
  },
  {
    version: 3,
    up: (db) => db.exec(MIGRATION_V3),
  },
  {
    version: 4,
    up: (db) => db.exec(MIGRATION_V4),
  },
  {
    version: 5,
    up: (db) => db.exec(MIGRATION_V5),
  },
  {
    version: 6,
    up: (db) => db.exec(MIGRATION_V6),
  },
  {
    version: 7,
    up: (db) => db.exec(MIGRATION_V7),
  },
  {
    version: 8,
    up: (db) => db.exec(MIGRATION_V8),
  },
  {
    version: 9,
    up: (db) => db.exec(MIGRATION_V9),
  },
  {
    version: 10,
    up: (db) => db.exec(MIGRATION_V10),
  },
  {
    version: 11,
    up: (db) => db.exec(MIGRATION_V11),
  },
  {
    version: 12,
    up: (db) => db.exec(MIGRATION_V12),
  },
  {
    version: 13,
    up: (db) => db.exec(MIGRATION_V13),
  },
  {
    version: 14,
    up: (db) => db.exec(MIGRATION_V14),
  },
  {
    version: 15,
    up: (db) => db.exec(MIGRATION_V15),
  },
  {
    version: 16,
    up: (db) => db.exec(MIGRATION_V16),
  },
  {
    version: 17,
    up: (db) => db.exec(MIGRATION_V17),
  },
  {
    version: 18,
    up: (db) => db.exec(MIGRATION_V18),
  },
  {
    version: 19,
    up: (db) => db.exec(MIGRATION_V19),
  },
  {
    version: 20,
    up: (db) => {
      db.exec(MIGRATION_V20.tables)
      try {
        db.exec(MIGRATION_V20.fts)
      } catch {
        // 没有 FTS5 的构建：检索走 LIKE 兜底（见 agentMemories.searchAgentMemories）。
      }
    },
  },
  {
    version: 21,
    up: (db) => db.exec(MIGRATION_V21),
  },
  {
    version: 22,
    up: (db) => db.exec(MIGRATION_V22),
  },
  {
    version: 23,
    up: (db) => db.exec(MIGRATION_V23),
  },
  {
    version: 24,
    up: (db) => db.exec(MIGRATION_V24),
  },
  {
    version: 25,
    up: (db) => db.exec(MIGRATION_V25),
  },
  {
    version: 26,
    up: (db) => db.exec(MIGRATION_V26),
  },
  {
    version: 27,
    up: (db) => db.exec(MIGRATION_V27),
  },
]

export const TEAM_SCHEMA_VERSION = TEAM_MIGRATIONS[TEAM_MIGRATIONS.length - 1].version
