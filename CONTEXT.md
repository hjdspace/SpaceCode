# SpaceCode Domain Model

> This is a glossary. It defines the ubiquitous language across SpaceCode features.
> No implementation details. No specs. Just terms and their definitions.

## Session Orchestration (会话编排)

| Term | Definition |
| --- | --- |
| **Orchestration Graph (编排图)** | A user-authored DAG of Task Nodes connected by Edges, run as a one-shot pipeline. _Avoid_: canvas workflow, pipeline plan. |
| **Task Node (任务节点)** | A canvas card that executes exactly one prompt against a fresh, context-isolated chat session per run. Reuses the ordinary session system (appears in the sidebar). _Avoid_: agent node, job. |
| **Edge (依赖连线)** | A trigger-only dependency: the target node starts after the source node's turn settles. No data flows across an Edge. |
| **Draft (节点草稿)** | The prompt text a user types into a node's chat window before the graph runs. Sent as the node's first message only on Run. |
| **Run (运行)** | One execution of an entire graph. Each Run creates fresh sessions for every node; results are viewable by expanding the node. |
| **Node Status** | A Task Node's lifecycle state within a Run: `pending` → `running` → `settled`, or `failed` / `skipped`. A node is `settled` when its turn ends normally — regardless of whether the LLM's output reads as success. |
| **Failure Propagation (失败传播)** | On node failure, downstream nodes become `skipped`; unrelated parallel branches keep running. Retry re-runs the failed node and auto-resumes its skipped descendants. |
| **Concurrency Gate (并发闸门)** | The orchestration layer's own cap on simultaneously `running` nodes; ready-but-over-cap nodes queue. Independent from the engine process pool's eviction. |
| **Structure Lock (结构锁)** | While a Run is in progress the graph's structure is frozen: no Task Node or Edge may be added or removed, and Drafts of not-yet-started nodes stay editable. Layout is *not* part of the lock — a Task Node can be dragged and re-arranged at any time. |
| **Drawer (节点抽屉)** | The in-canvas expanded view of a Task Node showing the full chat session with streaming output. _Avoid_: modal, popup window. |

## Skill Manager

## Core Terms

| Term | Definition |
| --- | --- |
| **Center Library (中心库)** | SpaceCode's unified local Skill repository at `~/.spacecode/skills`. The single source of truth for all managed Skills. |
| **Center Skill (中心库 Skill)** | A Skill directory that has been imported into the Center Library and has a database record. Its directory name is the default Skill ID. |
| **Agent Skill (Agent Skill)** | A Skill that lives in an Agent's own directory. May be managed (has a Target record) or unmanaged (orphan file). |
| **Target** | A single Skill's installation record in a single Agent's directory. Records the actual install mode (link or copy), hash, and status. |
| **Claim** | The reason a Target exists. Either `direct` (user installed it individually) or `pack` (installed via a Skill Pack). One Target can have multiple Claims. |
| **Skill Pack (技能包)** | A named group of Center Skill IDs. Not bound to any Agent. Can be applied to and revoked from multiple Agents. |
| **link** | A symlink in the Agent directory pointing to the Center Library Skill. Center Library updates propagate automatically. |
| **copy** | A recursive file copy of the Center Library Skill into the Agent directory. Requires explicit sync afterward. |
| **Unmanaged (未管理)** | A Skill file exists in an Agent directory or the Center Library, but the database has no trusted record for it. |
| **Copy Divergence (copy 分叉)** | Both the Center Library Skill and the Agent's copy have changed. Cannot be auto-resolved. |

## Agent Registry

| Term | Definition |
| --- | --- |
| **Agent** | A coding assistant tool that has its own Skills directory. SpaceCode manages Skill distribution to Agents. |
| **Agent Registry** | The built-in list of known Agents (Claude Code, Pi, Codex, Cursor, Trae) and their Skill directory paths. Extensible with custom entries. |
| **Chat Agent (会话智能体)** | A persona a chat session runs as, defined by one `*.md` file under `.claude/agents` or pi's agent directories and chosen in the chat input. Not an **Agent** above (a tool SpaceCode distributes Skills to), and not the engine's `Agent` tool (which *delegates* to a fresh child session). _Avoid_: sub-agent, smart agent. |

## Voice Input (语音输入)

| Term | Definition |
| --- | --- |
| **Voice Input (语音输入)** | Converting speech captured by the local microphone into text placed in the active chat composer. Never sends the message by itself. _Avoid_: voice message, audio message, speech command. |
| **Recording Session (录音会话)** | One bounded recording episode from start to stop, cancel, or failure. Bound to exactly one chat composer and its chat session; leaving that session ends it. |
| **Live Transcript (实时转写)** | The provisional, continuously revised text shown while a Recording Session is active. Not part of the composer's durable content. |
| **Final Transcript (终稿)** | The text a Recording Session commits to the composer when it stops. The only transcript that becomes composer content. |
| **Speech Model (识别模型)** | The pinned, locally stored ASR model bundle Voice Input depends on. Downloaded on first use and integrity-checked before use. |

## Generative UI (生成式 UI)

| Term | Definition |
| --- | --- |
| **GenUI Card (生成式 UI 卡片)** | A live, interactive block the assistant produces, rendered in the conversation at the position of the message that produced it. Its state belongs to the card, not to the message. _Avoid_: widget, component, preview. |
| **Card Schema (卡片 Schema)** | The declarative document a GenUI Card is rendered from. The only artifact the assistant is asked to produce for a card. _Avoid_: config, template, page. |
| **Card Sandbox (卡片沙箱)** | The isolated execution environment a GenUI Card runs in. It has no network access and no handle on the app, its data, or other cards. |
| **Card Action (卡片动作)** | An operation a GenUI Card may ask SpaceCode to perform on the user's behalf: submit, copy, expand, open link. The app decides whether and how; the card never acts directly. |
| **Card Submission (卡片提交)** | The user completing a GenUI Card and submitting its payload. Produces a chat message carrying a human-readable summary plus the full payload for the model. |
| **GenUI Skill (生成式 UI 技能)** | The Skill that teaches an Agent the Card Schema protocol and output contract. Its presence is what enables card generation; it is distributed like any other Center Skill. |

## Image Generation (内置生图)

| Term | Definition |
| --- | --- |
| **Image Generation (内置生图)** | Producing raster images from a prompt, or from a prompt plus reference images, as a built-in SpaceCode capability. Requires no user installation and is available on every engine. _Avoid_: imagegen plugin, drawing, AI paint. |
| **Image Model (生图模型)** | The provider-side model that produces images, chosen in Settings independently of the chat model and of any Profile. Its name stays editable even when a preset supplied it. _Avoid_: chat model, vision model. |
| **Dialect (方言)** | One provider family's actual image wire format: which endpoint edits use, whether batching exists, whether images come back as bytes or as a URL, and where per-image errors appear. Three Dialects exist; "OpenAI-compatible" is not one of them. _Avoid_: protocol, adapter, provider type. |
| **Image Binding (生图绑定)** | The resolved combination of Dialect, base URL, credential and Image Model that a call is executed against. Lives only in the host process. |
| **Variant (变体)** | One of several images produced from the *same* prompt. Produced by separate requests, never by a provider-side batch parameter. |
| **Batch (批量)** | Several images produced from *distinct* prompts in one call. Shares its concurrency cap with Variants. _Avoid_: job, queue. |
| **Image Artifact (生图产物)** | An image file written into the workspace's image output directory. Never overwrites an existing file; a name collision produces a new version. Appears in the artifacts panel. |
| **Authorization Gate (授权闸门)** | The host's own decision point that every image call must pass before its first outbound request, because generation is billable. Belongs to the host, not to either engine's permission pipeline. _Avoid_: permission card, tool approval. |
| **Session Allowance (本会话放行)** | A user's decision to stop asking for the rest of one chat session. Scoped to that session; never global, never surviving an app restart. |
| **Item Outcome (逐图结果)** | The per-image result of a call: `succeeded`, `failed`, or `cancelled`. Cancellation is never folded into failure. Any success makes the call a success with a per-item report. |

## Work Assistant Routing (办公助手路由)

| Term | Definition |
| --- | --- |
| **Work Assistant (办公助手)** | A **Chat Agent** with `mode='work'`, offered in work mode. Bundles a persona prompt with bound Skills. _Avoid_: work agent, office bot. |
| **General Session (通用会话)** | A work-mode session not yet bound to a Work Assistant. Its first message is held until a Routing Decision or a manual choice determines what the session runs as. _Avoid_: empty session, shell session. |
| **Assistant Router (助手路由)** | The decision layer that picks what a General Session runs as, from the user's first message and the available Work Assistants. Uses a user-configurable decision model, separate from the chat engine. _Avoid_: dispatcher, classifier. |
| **Routing Decision (路由决策)** | One Assistant Router evaluation's outcome: ranked candidates with confidence. Either binds an assistant automatically or defers to the user. Happens once per session, before the engine starts. |
| **Routing Candidate Card (路由候选卡)** | The inline timeline card offering top candidates when a Routing Decision is not confident enough, or routing is unavailable. Always includes a General Conversation escape. Anchored at the first message's position. |
| **General Conversation (通用对话)** | Running a work session as no Work Assistant: no persona prompt, no bound Skills. An explicit user choice or fallback outcome, not an error state. |
| **Routing Hints (路由提示)** | Optional per-assistant disambiguation text fed to the Assistant Router alongside the description. |

## Personal Agent (个人助手团队)

| Term | Definition |
| --- | --- |
| **Team (团队)** | The local container that owns a roster of Teammates, Channels and Workflows. One desktop installation has one Team; remote humans and multi-device membership are out of scope. |
| **Teammate (队友)** | A persistent, named AI collaborator with its own instructions, model, avatar and optional working directories. It can be talked to directly, exchange Mailbox messages, speak in Channels and execute Tickets, and keeps its identity across provider switches and restarts. _Avoid_: agent, bot, worker. |
| **Engine Teammate (引擎队友)** | A runtime sub-agent an engine spawns inside one chat session — the existing Agent Team mechanism with a team context, teammate transcripts and a team status bar. It has no persisted identity or workspace of its own. Not a **Teammate**. _Avoid_: teammate, sub-agent. |
| **Teammate Template (队友模板)** | An existing persona a Teammate can be created from: a Chat Agent file or a Work Assistant. A template is a starting point, not the Teammate's identity. |
| **Direct Conversation (直接对话)** | The persistent conversation between the user and one Teammate. Never a Ticket: the user is present, so authorization is implicit. _Avoid_: DM thread, private chat. |
| **Mailbox (邮箱)** | The delivery mechanism for messages between Teammates. A message carries content and an expectation of reply, never authorization. The Router receives a copy. _Avoid_: agent bus, queue. |
| **Channel (频道)** | A shared conversation with several participants, human or Teammate. A Teammate speaks only when mentioned or assigned a task. _Avoid_: group chat, room. |
| **Channel Participant (频道成员)** | A member of a Channel, either the local human or a Teammate. Its kind is recorded so remote humans can be added later without reshaping the model. |
| **Workflow (工作流)** | A reusable, ordered definition of Steps that combines Teammates, models and Approval Steps. Each Step's output feeds the next. Distinct from an **Orchestration Graph**, where edges only trigger and no data flows. _Avoid_: routine, pipeline, flow. |
| **Workflow Run (工作流运行)** | One execution of a Workflow. Maps to exactly one Ticket; each Step becomes an Assignment under it. |
| **Step (步骤)** | One unit inside a Workflow: a named Teammate, an optional model override and an instruction. |
| **Approval Step (审批步骤)** | A Step that waits for the user's decision before the Workflow continues. |

## Super Agent (超级代理)

| Term | Definition |
| --- | --- |
| **Router (协调者)** | The fixed first Teammate and project manager: coordinates across Teammates, creates Tickets and summarizes. Visible and talkable like any Teammate, but never executes work itself. _Avoid_: dispatcher, orchestrator. |
| **Mandate (授权)** | The immutable authorization behind a Ticket: policy version, scope, strength and basis. Expanding scope requires a new Ticket. |
| **Ticket (工单)** | One authorized unit of unattended work. Owns its Mandate, inputs, Assignments and ending state; its life is independent of any engine process. |
| **Assignment (执行)** | The binding between a Ticket and one Teammate's execution, identified by a teammate and a working directory. A Workflow Step is one Assignment. |
| **Attention (待处理)** | A concrete question or permission request that waits for the user; it persists until answered and stays auditable afterwards. |
| **Worker (执行角色)** | The role a Teammate plays during one Assignment. Not a separate entity. _Avoid_: worker agent, sub-agent. |

## Operations

| Term | Definition |
| --- | --- |
| **Distribute (分发)** | Install a Center Skill into one or more Agent directories via link or copy. |
| **Adopt (接管)** | Import an unmanaged Agent Skill into the Center Library, optionally replacing the Agent's copy with a symlink. |
| **Revoke (撤销)** | Remove a Skill Pack's Claims from an Agent. Only deletes files when no Claims remain. |
| **Diagnose (诊断)** | Scan the Center Library and all Agent directories for issues: unmanaged, broken links, outdated copies, conflicts. |
| **Snapshot (快照)** | A JSON export of the entire Skill Manager state. Used for backup, debugging, and SQLite recovery. |
