# SpaceCode 系统性能极限审计（100× 计划 · 只读分析）

> 2026-12-11 · 方法：开发实例（`REMOTE_DEBUGGING_PORT=9333 npm run electron:dev`，独立 userData 不动生产实例）实测 + 源码取证。全部数字来自本机真实运行，非推测。
> 已落地的历史优化（trace 管线、窗口化渲染、流式增量渲染、首载减重）已计入基线，不重复计算收益。

## 0. 关于「100 倍」的第一性原理结论（先说结论）

**「系统整体快 100 倍」不是一个物理可实现的目标，也不是这个系统当前的真实瓶颈所在。** 依据实测：

1. **交互已经不卡了**。12-09 落地的转录瘦身修复后，本次复测：打字 key→paint p50 10ms / p90 15ms；滚消息列表 0 个 ≥80ms LoAF；斜杠菜单 48ms；流式期间前台交互 0 卡顿（scenario-stream / scenario-bgstream 全绿）。日常交互层已接近此架构（Electron + Vue 单渲染进程）的合理水平。
2. **剩余的大数字全部集中在 3 个「批处理型」环节**（切会话、启动恢复、checkpoint 扫描），它们是结构性问题——同一份 JSONL 被反复全文读取、全文 JSON.parse、全文传输、全文重建——这些环节存在 **10×–100× 量级的可压缩空间**。
3. **引擎侧（LLM 推理 + CLI 子进程）不在优化射程内**（`engine/` 只读），而它决定了「发消息→首 token」的主观等待。UI 层能做的是把冷启动窗口从秒级压到百毫秒级，不能改变模型推理时间。

因此本方案的框架是：**把 100× 目标拆到它物理上成立的 4 个环节**（P0 切会话 10×、启动恢复 20×、checkpoint 预览 100×、冷启动 spawn 链路 3–5×），其余环节维持既有棘轮不回退。合计体感由「数秒级阻塞」降为「百毫秒级响应」，这已是 Electron 架构内的天花板；再往上需要换架构（见 §6）。

---

## 1. 实测基线（证据）

### 1.1 切会话（最大痛点，1.1–3.4s）

| 场景（13 个会话已水合后） | 实测 | 归因（trace） |
|---|---|---|
| `selectSession` 暖切换（已水合，无 IO） | **1130ms / 800ms / 1238ms** | `EvaluateScript+RunMicrotasks 1784ms` 单帧长任务：消息数组整体替换 → Vue 响应级联重建（AgentTimeline `displayItems`、`MessageList` 窗口重算、38 个子组件树重挂） |
| `selectSession` 冷切换（未水合，后台 hydrate） | 3414ms | `getFullSession` IPC 45–179ms + `buildMessagesFromHistory` 2–58ms **都不慢**；慢在 hydrate 落地后第二次全量渲染 + `import.then`（懒加载 chunk）主线程编译 |
| LoAF 记录 | 切换期 712/875/1133ms | `[DIV.onscroll] MessageList.vue:handleScroll` 在长任务期间排队倾泻 |

**关键发现**：水合的数据管道本身不慢（17MB JSONL：IPC 179ms + restore 58ms），**慢的是渲染侧「整体替换 session.messages 触发的全量重建」**。`AgentTimeline` 的 `timelineEvents` computed 有缓存（`timelineEvents.ts:300` 缓存键比对），但缓存键构建本身每次遍历全部消息拼接字符串（实测 391 条消息 2ms/次，非热点）；真正的热点是 **`session.messages = restoredMessages` 一句赋值让 391 条消息 × 每条 N 个工具卡的组件树全部重挂**（MessageList 窗口化只救了 DOM 数量，救不了组件树重建）。

### 1.2 启动恢复（3.1s）

- `listAllSessions()` IPC 实测 **3137ms**（156 个会话）：`sessionHistoryManager.ts` 对 `~/.claude/projects` 下**每个 JSONL 全文读取 + 全行 JSON.parse**，只为提取 `firstUserMessage / lastMessageTimestamp / cwd`（`readSessionLiteFromFile`）。464MB 转录、209 个文件，启动时全部读一遍。
- 渲染层 nav timing：DOMContentLoaded 27.7s（dev 模式含 vite 无预编译，生产不可比，不作为证据）。

### 1.3 Checkpoint 扫描（隐性 100× 候选）

- `selectSession` → `loadTurnCheckpoints` → 主进程 `listSessionTurnCheckpoints`：**再次全文读取同一份 JSONL + 全行 JSON.parse**（`readSessionJsonl`，与 1.2 第三次读同一文件），然后对**每轮 × 每个被跟踪文件**读两份备份文件 + 全量 diff（`buildTurnCodePreview`）。实测单次 162ms（162ms 是这个会话只有 954 行的情况；1.1 中 391 条消息的会话此路径随轮数线性放大，且**每次切会话都重做**，无缓存）。
- 一个 50 轮、每轮 10 文件的历史会话 = 500 次 `readFileSync` + 500 次 diff，全部在主进程事件循环上。

### 1.4 持久化（已修但留有尾巴）

- `saveSessionsToStorage` 全路径实测 43ms（prepare 18 + payload 16 + setItem 9，13 会话水合、payload 1.27MB）——**不再是主要卡顿源**（12-09 修复生效）。
- 但注意触发频率：turn 生命周期内 10+ 处 `sink.persist()`，每次都是**全量 226 会话重新 prepare + stringify**（无 dirty 标记 / 无增量）。会话数增长时这是 O(N) 每轮的固定税。
- 原始数据规模证据：`JSON.stringify(sessions)` 原始 18MB → 瘦身后 1.27MB。**18MB 的响应式对象常驻内存**是每次切换都要过一遍 GC 的根因（trace 中 MinorGC 68ms × 多次）。

### 1.5 已确认不构成瓶颈（不必再看）

- 打字/滚动/斜杠菜单/流式期间交互：全部 0 LoAF（既有批量 patch + 窗口化工作的正收益）。
- `timelineEvents` 缓存键构建：2ms/次，391 消息。
- 水合的 restore 阶段：58ms/17MB。
- 首载 bundle：892KB entry + 2.1MB 初始 JS（预算内），check:performance 通过项。
- 团队 SQLite：440KB，WAL 模式，查询分页（ADR-0022 已约束）。

---

## 2. 根因结构图

三个大数字共享同一个结构性根因——**「转录 JSONL 是唯一真相源，但没有任何一层为它建索引」**：

```
同一份 17MB JSONL，一次用户会话生命周期内被读几遍？
  启动      listAllSessions      全文读+parse（第一遍）→ 3.1s ★
  切入会话  getFullSession       全文读+parse（第二遍）→ IPC 179ms
  切入会话  loadTurnCheckpoints  全文读+parse（第三遍）+ N×备份读+diff → 162ms～秒级 ★
  流式落盘  （engine 写）         —— 真相源本身
  localStorage 快照               —— 并行真相源（18MB→1.27MB 瘦身镜像）
```

- **读侧无索引**：没有任何 mtime+size 缓存、没有摘要侧车（sidecar）、没有行偏移索引。`readSessionLiteFromFile` 甚至在元数据 sidecar（`*.metadata.json`，引擎已写）存在时仍全文读 JSONL 找 `firstUserMessage`。
- **渲染侧无增量**：`session.messages = restoredMessages` 整体替换是 1.1s 长任务的直接原因。`MessageList` 的窗口化发生在「列表项渲染」层，但组件树本身（每个 user-group / tool-group / 卡片）仍是全量重建。
- **持久化无脏标记**：saveToStorage 恒全量。当前 43ms 可忍，会话数 ×5 后不可忍。

---

## 3. 方案（按收益/风险排序，均不新增运行时资源、不减功能）

### P0-1 转录索引层：为 `~/.claude/projects/*.jsonl` 建摘要侧车 + 主进程缓存 【预期：启动 3.1s→150ms，切会话省一遍重读】

**做法**（全部主进程侧，渲染层零改动）：
1. `readSessionLiteFromFile` 改为：优先读 `<sessionId>.metadata.json`（引擎已写，含 timestamps）+ 一个自维护的 `<sessionId>.lite.json` 侧车（`{mtimeMs, size, firstUserMessage, lastMessageTimestamp, cwd, turnCount}`）。侧车缺失/失效（mtime 或 size 变化）才回退全文扫，扫完写侧车。
2. `getFullSession` 结果加 `Map<sessionId, {mtimeMs, size, messages}>` 缓存（失效同上）。同一个会话切换 5 次只 parse 1 次。
3. `loadTurnCheckpoints` 复用同一份缓存 + 把「用户消息轮次 → snapshot」的映射也存进侧车（`{userMessageId → snapshotRef}`），扫描从 O(全文) 降为 O(轮数)。

**收益评估**（保守）：启动 3.1s→~150ms（20×，只剩 readdir+stat）；checkpoint 162ms→<10ms（16×，热缓存后 0 读）；`getFullSession` 二次起 0ms。侧车体积 ~2KB/会话，写放大可忽略（mtime 未变不写）。

**验证方法**：`npm run electron:dev` + `cdp-eval.mjs` 实测 `listAllSessions()` 计时（目标 <200ms）；`scenario-daily.mjs` 冷启动段 LoAF 消失；单测覆盖侧车失效回退（改 mtime 后内容更新正确）。

**风险**：低。侧车损坏时回退现行为（全文扫），语义不变。唯一注意点是 engine 写 JSONL 与主进程写侧车的并发——用「写前 stat、写后重 stat」或直接以 engine 落盘为唯一写者、主进程只读侧车目录并在读取时惰性生成。

### P0-2 切会话渲染增量：以「替换当前视图消息」为「按 id diff 合并」 【预期：暖切换 1130ms→150–250ms】

**做法**（渲染层，`hydration.ts` + `MessageList.vue`）：
1. `hydrateSessionsFromJsonl` 不再 `session.messages = restoredMessages`，改为**就地合并**：按 `(role, content 相似度 or 引擎 uuid)` 对齐，保留未变消息的对象身份（Vue 组件不重挂，只 patch 文本差异）；新消息 push，消失的消息 splice。
2. 已知约束照旧：前端特有 metadata（duration/artifacts/genUiCards…）按现有位置对齐逻辑合并——**这一步是本项的主要正确性风险**，现有 `oldExtraMetaByAssistantIdx` 逻辑要跟着改成基于对齐结果。
3. 暖切换路径（已水合）：`selectSession` 里当前真正慢的是**视图整体切换**（38 个子组件树重挂）。短期先做 1（冷切换收益），暖切换的组件树重建需要 keyed 分层（见 P1-2），分两步走。

**收益评估**：冷切换从 3.4s→~0.5s（水合落地后不再触发全量重挂）；暖切换暂无明显改善（诚实预期），待 P1-2。

**验证方法**：trace-switch.mjs 对比 `EvaluateScript+RunMicrotasks` 主峰（目标 <300ms）；回归项——genUi 卡片提交状态、teammate 转录折叠、图片附件回填（hydration 现有竞态测试已覆盖大部分，需补「合并后卡片状态」用例）。

### P0-3 Checkpoint 懒加载 + 缓存 【预期：切换路径去掉 162ms+ 线性放大项】

- `loadTurnCheckpoints` 改为**进入会话时只取轮次骨架**（轮数、每轮时间戳，来自 P0-1 侧车），`filesChanged/insertions/deletions` 等用户展开某轮时才按需算（单轮 = 至多几十个文件读，<20ms）。
- 结果按 `(sessionId, 转录 mtime)` 缓存，转录未变不重算。
- **收益**：切换路径上的 checkpoint 成本从 162ms（且随历史线性放大到秒级）→ ~0；展开单轮首开 <50ms。这是四个环节里唯一能宣称「两个数量级」的点：50 轮 × 10 文件的会话从 ~5s 的隐藏成本降到按需 <50ms/轮。

### P1-1 冷启动预热链（发消息→首 token）【预期：3–5×，体感为主】

「正在启动引擎数秒」问题（工单历史）。spawn 链 = 引擎进程冷启 + MCP 握手 + system/init。UI 侧可做的：
1. **会话卡片 hover/列表可见即预热**：现已有 `warmup` 机制（`initClaudeCodeSession` 支持 warmup），但触发点太晚。把预热提前到「会话进入侧栏可见区域」或「上次活跃会话在启动恢复后立即预热」，用户点进时已在运行。
2. warmup 的配置漂移保护已正确实现（漂移不拉起），保持语义。
3. **收益评估**：取决于用户行为（点进即发消息的场景收益最大），引擎 spawn 2–4s 窗口被隐藏到启动后台。风险：预热进程数上限需保持现有回收机制（`perf(engine): 回收空闲会话`已做），不新增资源占用峰值。

### P1-2 暖切换组件树 keyed 化（P0-2 的后半）【预期：暖切换 →<200ms】

`MessageList` 的 `displayItems` 键已是 `groupId`，但 user-group 内部的 `AgentTimeline` 子树在 session 切换时因父组件重建而全量重挂。方案：把「当前 turn 的活跃子树」与「历史轮次」的组件边界对齐（历史轮次在会话间切换时保持惰性挂载——现已有窗口化，把窗口化从「渲染项数」升级为「挂载组件树数」）。

### P1-3 saveToStorage 脏标记【防未来回退】

`chatSession` store 记录 dirtySessionIds；`saveSessionsToStorage` 只对 dirty 会话重 prepare，其余直接复用上次的 payload 片段（`Map<sessionId, string>` 按会话序列化，localStorage 存拼接结果不变）。43ms→<10ms，更重要的是消掉会话数增长的 O(N) 税。**注意**：`estimateUtf16Bytes > SESSION_PAYLOAD_LIMIT` 的分级降级逻辑要保留全量判断，只在 payload 组装层做增量。

### P2（随批不做，记入 backlog）

- `dist-electron` 陈旧产物清理（check:performance 当前报「stale build artifacts」——16 个 claudeCodeIPC-*.js 历史哈希共存，clean:electron 没跑在 CI 前）。
- CSS 总量 1460KB 略超预算 1425KB（棘轮警报，需要一次样式 audit 收回 35KB）。
- `Partitions/claude-code-desktop` 666MB 缓存（用户数据健康问题，非性能，但值得加「清理缓存」入口）。

---

## 4. 收益汇总与「100×」的落点

| 环节 | 现状 | 方案后 | 倍数 | 依据 |
|---|---|---|---|---|
| 启动恢复 `listAllSessions` | 3137ms | ~150ms | **20×** | 侧车消除 464MB 全读 |
| 冷切换会话 | 3414ms | ~500ms | **7×** | P0-2 消除全量重挂 |
| Checkpoint 扫描（50 轮会话） | ~5s 隐藏 | 按需 <50ms/轮 | **100×** | P0-3 懒加载+缓存 |
| 暖切换会话 | 1130ms | <200ms | 5× | P1-2（二期） |
| 冷启动引擎 | 2–4s 白等 | 后台隐藏 | 3–5×（体感） | P1-1 |
| 持久化/轮 | 43ms | <10ms | 4× | P1-3 |
| 交互（打字/滚动/流式） | 已达标 | 保持 | 1× | 既有棘轮 |

**诚实的结论**：单一指标 100× 只在 checkpoint 环节成立；「切会话+启动」合计从 3.4s→0.5s 量级。系统**吞吐型**操作合计提升约 20×，交互层维持已达标状态。要宣称更高，必须动 `engine/`（只读约束）或换掉 Electron 渲染架构——两者都在本题射程外（见 §6）。

## 5. 验证方法（每项都先建基线再动手）

全部沿用本仓库已有 harness（`scripts/debug/ui-jank-harness/`），无需新建工具：
1. **启动**：`cdp-eval.mjs` 计时 `listAllSessions()`（基线 3137ms 已记录在案）。
2. **切换**：`trace-switch.mjs` + `analyze-trace.mjs`（基线：`EvaluateScript 1784ms` 主峰已存档于 D:/tmp/trace-switch-*.json）；`scenario-daily.mjs` 复测切会话段 LoAF（基线 823/875/1133ms）。
3. **checkpoint**：`cdp-eval.mjs` 计时 `loadTurnCheckpoints`（基线 162ms，需补一个 50 轮大會话的放大基线——建议先造数据再实施）。
4. **回归门禁**：`npm run test:changed` + `npm run build`；hydration 竞态、genUi 卡片状态、teammate 转录恢复是 P0-2 的高危回归面，现有测试已覆盖大部分，缺口在合并路径。

## 6. 被评估并否决的路线（避免后续重复讨论）

- **重写渲染层为非 Vue / 原生**：违反「不牺牲可维护性」，且实测交互层已达标，收益只在暖切换组件重挂（P1-2 以 1/100 的成本拿到大部分）。
- **localStorage → SQLite（渲染会话索引）**：ADR-0022 已为团队域走 SQLite；聊天会话索引迁 SQLite 会把「整体 payload 写」变「增量行写」，是 P1-3 脏标记的更重替代。若 P1-3 落地后仍见 O(N) 增长，再升此方案，当前不必。
- **engine/ 侧改造**（流式协议、spawn 提速）：只读约束，明确出界。
- **Web Worker 化水合**：水合的 parse 本身仅 58ms/17MB，瓶颈在渲染不在 CPU，Worker 化收益 <10ms，徒增复杂度。
- **虚拟滚动重写（自研/引入库）**：窗口化已存在且工作正常，重写无增量收益。

## 7. 实施顺序建议

P0-1（纯主进程，风险最低、启动收益立现）→ P0-3（依赖 P0-1 侧车）→ P0-2（渲染层，正确性风险最高，需补测试）→ P1-1/P1-3（小改）→ P1-2（独立 PR）。每步独立可回退，全部完成后复跑 §5 全套基线。
