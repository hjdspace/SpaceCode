import type { Attachment, Message, MessageMetadata, MessageTimelineEvent, ImageAttachment, ToolCall } from '@/types'
import { projectGenuiCards } from '@/lib/genui/cardProjection'
import { parseEngineUserPrompt } from '@/shared/promptEnvelope'

/**
 * 把 Claude Code JSONL 格式的历史消息流转换为内部 Message[] 结构。
 *
 * 复用现有的渲染管线（AgentTimeline / MessageItem / 工具卡片），关键是要
 * 还原以下字段，使其与实时流式产生的 Message 形状保持一致：
 *
 *   • user 文本 + 附件                  → role: 'user', content + attachments
 *   • assistant 文本块 (text)           → 拼接到 content
 *   • assistant 思考块 (thinking)       → reasoning + 'reasoning' timelineEvent
 *   • assistant 工具调用 (tool_use)     → toolCalls[] + 'tool_call' timelineEvent
 *   • user 内的 tool_result             → 回填到对应 toolCalls 项的 output / status
 *   • teammate 消息 (sidechain / type)  → role: 'system' 文本展示
 *
 * 顺序很重要：thinking → text → tool_use 在同一条 assistant 消息里依出现顺序排列，
 * 这样 AgentTimeline 才能按时间线把它们错落地铺出来。
 *
 * 同一 msgId 的多条 JSONL 记录会被合并为一条 Message（Claude Code 的 JSONL
 * 格式中，一次 assistant 回复可能被拆成多行，如 text 行 + tool_use 行）。
 */
export type RestoredMessage = Omit<Message, 'id' | 'timestamp'> & { id?: string; timestamp?: number }

/**
 * Claude Code JSONL 转录记录的宽松形状：由引擎原样落盘、字段随版本演进，
 * 这里只声明本模块消费到的字段，其余通过索引签名按 unknown 读取。
 */
export interface JsonlRecord {
  type?: string
  uuid?: string
  timestamp?: number | string
  isMeta?: boolean
  isVisibleInTranscriptOnly?: boolean
  isSidechain?: boolean
  isApiErrorMessage?: boolean
  message?: {
    id?: string
    model?: string
    content?: unknown
    usage?: Record<string, unknown>
    [key: string]: unknown
  }
  attachments?: JsonlAttachment[]
  agentName?: string
  subagent_type?: string
  agentTaskId?: string
  taskId?: string
  agentId?: string
  name?: string
  teamName?: string
  team_name?: string
  team?: string
  status?: string
  state?: string
  event?: string
  subtype?: string
  origin?: { kind?: string }
  [key: string]: unknown
}

const COORDINATOR_PROMPT_PREFIX = 'The coordinator sent a message while you were working:\n'
const COORDINATOR_PROMPT_SUFFIX = '\n\nAddress this before completing your current task.'
const SYSTEM_REMINDER_OPEN = '<system-reminder>'
const SYSTEM_REMINDER_CLOSE = '</system-reminder>'

/** 去掉整条消息最外层的一对 <system-reminder> 标签（不删除内部正文）。 */
function stripOuterSystemReminder(text: string): string {
  const trimmed = text.trim()
  if (trimmed.startsWith(SYSTEM_REMINDER_OPEN) && trimmed.endsWith(SYSTEM_REMINDER_CLOSE)) {
    return trimmed.slice(SYSTEM_REMINDER_OPEN.length, trimmed.length - SYSTEM_REMINDER_CLOSE.length).trim()
  }
  return trimmed
}

/**
 * 解开引擎对「运行中收到的协作消息」加的包装（见 engine/src/utils/messages.ts wrapCommandText）。
 * SendMessage 续跑/插队时，用户真正发的内容夹在前后缀之间，面板气泡只该显示这段原文。
 */
function unwrapCoordinatorPrompt(text: string): string | null {
  const candidate = stripOuterSystemReminder(text)
  if (!candidate.startsWith(COORDINATOR_PROMPT_PREFIX)) return null
  if (!candidate.endsWith(COORDINATOR_PROMPT_SUFFIX)) return null
  return candidate.slice(COORDINATOR_PROMPT_PREFIX.length, candidate.length - COORDINATOR_PROMPT_SUFFIX.length)
}

/** JSONL 记录里的 UI 附件信封（旧版 raw.attachments / 图片） */
export interface JsonlAttachment {
  type?: string
  id?: string
  name?: string
  path?: string
  isFolder?: boolean
  mimeType?: string
  previewUrl?: string
  data?: string
  [key: string]: unknown
}

/** 粘贴长文本落盘的路径特征：<tmp>/SpaceCode[-uid]/pasted/pasted-<uuid>.txt */
function isPastedTextRef(filePath: string): boolean {
  return /[/\\]pasted[/\\]pasted-[^/\\]+\.txt$/i.test(filePath)
}

/**
 * 引擎正文里的 `@"路径"` 引用还原成附件卡片。
 * 工作区文件走的是 `@file:"…"` 内联 chip，不会落到这里；
 * `@"…"` 只由上传附件和粘贴落盘产生，按路径区分来源。
 */
function buildPromptFileAttachments(fileRefs: string[]): Attachment[] {
  return fileRefs.map(filePath => ({
    name: filePath.split(/[/\\]/).pop() || filePath,
    path: filePath,
    isFolder: false,
    source: isPastedTextRef(filePath) ? 'paste' : 'upload',
  }))
}

export function buildMessagesFromHistory(
  rawMessages: readonly unknown[],
  options: { subagentMode?: boolean } = {},
): RestoredMessage[] {
  const subagentMode = options.subagentMode === true
  const messages: RestoredMessage[] = []
  // toolUseId → 指向已经创建好的 ToolCall 对象，便于稍后用 tool_result 回填
  const toolCallIndex = new Map<string, { toolCall: ToolCall; messageRef: RestoredMessage }>()
  // assistant msgId → 已创建的 Message，用于合并同一 msgId 的多行 JSONL 记录
  const assistantMsgIndex = new Map<string, RestoredMessage>()
  // taskId → 任务终态。来自 <task-notification> 合成消息，函数末尾回填给
  // 引用同一 task_id 的 TaskOutput 工具调用（其 output 是取数时刻的快照）。
  const taskFinalStates = new Map<string, { status: 'completed' | 'failed', at: number }>()

  // ── 自动重试去重状态 ──
  // 当 429 限流等可恢复错误触发自动重试时，前端会通过 resendForRetry →
  // claudeCode.sendMessage 重新发送相同的用户消息，引擎会将其作为新的
  // user 记录写入 JSONL。同时引擎也会写入 isApiErrorMessage 的 assistant
  // 记录（内容为 "API Error: 429..."）。重载会话时这些记录会导致：
  //   1. 用户消息出现多遍（每次重试一遍）
  //   2. 助手消息中混入 "API Error: 429..." 错误文本
  // 通过以下状态在历史重建时清理这些重试痕迹，使恢复后的对话与首次对话一致。
  let lastUserText = ''                        // 上一条被保留的 user 消息文本
  let hadRealAssistantSinceLastUser = false    // 自上一条 user 消息后是否出现过真实助手回复
  let sawApiErrorSinceLastUser = false          // 自上一条 user 消息后是否出现过 API 错误助手消息

  /**
   * 判断一条 assistant JSONL 记录是否为引擎写入的 API 错误消息
   * （如 "API Error: 429 rate limit exceeded on dimension: tpm"）。
   * 引擎通过 createAssistantAPIErrorMessage 创建此类记录，带有 isApiErrorMessage 标记。
   * 作为兜底，也检查文本内容是否以 "API Error" 开头。
   */
  const isApiErrorAssistant = (raw: JsonlRecord): boolean => {
    if (raw.isApiErrorMessage === true) return true
    const content = raw.message?.content
    if (typeof content === 'string') {
      return content.trimStart().startsWith('API Error')
    }
    if (Array.isArray(content)) {
      const textBlocks = content.filter((b) => b?.type === 'text' && typeof b.text === 'string')
      const hasOtherBlocks = content.some((b) => b?.type === 'tool_use' || b?.type === 'thinking' || b?.type === 'redacted_thinking')
      // 仅当全部文本块都以 "API Error" 开头、且无 tool_use/thinking 块时，判定为纯错误消息
      if (textBlocks.length > 0 && !hasOtherBlocks) {
        return textBlocks.every((b) => b.text.trimStart().startsWith('API Error'))
      }
    }
    return false
  }

  const parseTimestamp = (raw: unknown): number => {
    if (!raw) return Date.now()
    if (typeof raw === 'number') return raw
    if (typeof raw !== 'string') return Date.now()
    const t = Date.parse(raw)
    return Number.isFinite(t) ? t : Date.now()
  }

  // 与引擎 computeStickyPromptText / stripSystemReminders 行为保持一致：
  // 只移除位于文本**开头**的 <system-reminder>…</system-reminder> 块（可能多段），
  // 保留中间和末尾的文本。用于「是否为 XML 合成消息」判定。
  // 注意：engine/src/components/messageActions.tsx 已有同名导出，但 engine/ 不在 src
  // 的 TS 编译范围内，无法直接导入，故在此保持逻辑同步。
  const stripSystemReminders = (text: string): string => {
    if (!text) return ''
    const CLOSE = '</system-reminder>'
    let t = text.trimStart()
    while (t.startsWith('<system-reminder>')) {
      const end = t.indexOf(CLOSE)
      if (end < 0) break
      t = t.slice(end + CLOSE.length).trimStart()
    }
    return t
  }

  const stringifyToolResult = (content: unknown): string => {
    if (content == null) return ''
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'string') return part
          if (part?.type === 'text' && typeof part.text === 'string') return part.text
          return JSON.stringify(part)
        })
        .join('\n')
    }
    if (typeof content === 'object') {
      try {
        return JSON.stringify(content)
      } catch {
        return String(content)
      }
    }
    return String(content)
  }

  // ── 本地命令脚手架识别 ──
  // UI 切换模型走 set_model control_request，引擎会向转录写入一组只给模型看的记录：
  //   <command-name>/model</command-name>… + <local-command-stdout>Set model to …</local-command-stdout>
  // 运行时前端从不把它们渲染成用户气泡（切换模型只发控制请求，不建消息）。
  // 若恢复时把命令记录当用户消息，它会和紧随其后的真实 prompt 变成连续 user 消息，
  // 再被 MessageList 的分组（只渲染首条）吞掉 —— 表现为「用户消息变成了 /model sonnet」。
  //
  // 判定：命令记录没有 turnOrigin（不是用户经 SDK 发出的真实命令），且下一条非 meta
  // 用户记录就是本地命令输出。真实调用的技能/命令带 turnOrigin: 'sdk'，不受影响。
  const userRecordText = (record: JsonlRecord): string => {
    const content = record.message?.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('')
  }

  // 子代理被 SendMessage 续跑/插队时，引擎把追问写成 isMeta 的 user 记录（origin=coordinator），
  // 正文还带 coordinator 包装。主会话要隐藏 isMeta，但子代理面板必须还原成一条用户消息气泡。
  const coordinatorPromptTextFor = (record: JsonlRecord): string | null => {
    if (!subagentMode || record.type !== 'user') return null
    const text = userRecordText(record)
    const unwrapped = unwrapCoordinatorPrompt(text)
    if (unwrapped !== null) return unwrapped
    if (record.isMeta === true && record.origin?.kind === 'coordinator') {
      const fallback = stripOuterSystemReminder(text)
      return fallback || null
    }
    return null
  }

  const localCommandScaffolding = new Set<JsonlRecord>()
  const rawRecordList = rawMessages as JsonlRecord[]
  for (let i = 0; i < rawRecordList.length; i++) {
    const record = rawRecordList[i]
    if (!record || record.type !== 'user') continue
    if (record.isMeta === true || record.isVisibleInTranscriptOnly === true) continue
    const text = userRecordText(record)
    if (!text.includes('<command-name>') && !text.includes('<command-message>')) continue
    if (record.turnOrigin) continue
    for (let j = i + 1; j < rawRecordList.length; j++) {
      const next = rawRecordList[j]
      if (!next || next.type !== 'user') continue
      if (next.isMeta === true || next.isVisibleInTranscriptOnly === true) continue
      const nextText = userRecordText(next)
      if (
        nextText.includes('<local-command-stdout>') ||
        nextText.includes('<local-command-stderr>')
      ) {
        localCommandScaffolding.add(record)
      }
      break
    }
  }

  // JSONL 由引擎原样落盘、字段随版本演进：统一按宽松记录形状消费，未知字段走索引签名
  for (const raw of rawMessages as JsonlRecord[]) {
    if (!raw || typeof raw !== 'object') continue

    // 跳过非对话型记录（permission-mode / queue-operation / file-history-snapshot / attachment 等）
    if (raw.type !== 'user' && raw.type !== 'assistant' && raw.type !== 'teammate') {
      continue
    }

    // 跳过引擎注入的元消息，与引擎 UI（VirtualMessageList：isMeta || isVisibleInTranscriptOnly → 隐藏）保持一致。
    // 这些消息对模型可见、但不应在转录里渲染。典型例子：调用技能时引擎会插入一条 isMeta 的 user 消息
    // （内容为 "Base directory for this skill: …" + 技能正文）。实时流不会显示它，
    // 但历史重建若不过滤，就会把技能正文渲染成一条用户消息（见 bug：技能内容被当成用户发送的消息）。
    const coordinatorPrompt = coordinatorPromptTextFor(raw)
    if ((raw.isMeta === true || raw.isVisibleInTranscriptOnly === true) && coordinatorPrompt === null) {
      continue
    }

    const ts = parseTimestamp(raw.timestamp)
    const messageId =
      typeof raw.uuid === 'string' && raw.uuid
        ? raw.uuid
        : typeof raw.message?.id === 'string' && raw.message.id
          ? raw.message.id
          : crypto.randomUUID()

    // ── 用户消息 ────────────────────────────────────────────────────
    // 注意：子代理（sidechain）消息在 JSONL 中同样以 type:'user'/'assistant' 记录，
    // 必须排除，交由下方 teammate 分支处理，否则会被渲染进主时间线。
    if (raw.type === 'user' && (subagentMode || !raw.isSidechain) && raw.message?.content !== undefined) {
      const content = raw.message.content
      const textParts: string[] = []
      const imageBlocks: Array<{ mimeType: string; dataUrl: string }> = []
      const toolResults: Array<{ tool_use_id: string; output: string; isError: boolean }> = []

      if (typeof content === 'string') {
        textParts.push(content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue
          if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text)
          } else if (block.type === 'tool_result') {
            toolResults.push({
              tool_use_id: block.tool_use_id,
              output: stringifyToolResult(block.content),
              isError: !!block.is_error,
            })
          } else if (block.type === 'image') {
            // 引擎把用户发的图片以 base64 content block 落进 JSONL。这里必须还原成
            // imageAttachments：正文里的 @image:"<id>" marker 只有配合同 id 的附件
            // 才会渲染成缩略图 chip，否则重开会话后只剩裸 marker 文本（截图看不见）。
            const source = (block as { source?: { type?: string; media_type?: string; data?: string; url?: string } }).source
            if (source?.type === 'base64' && typeof source.data === 'string' && source.data) {
              const mimeType = source.media_type || 'image/png'
              imageBlocks.push({ mimeType, dataUrl: `data:${mimeType};base64,${source.data}` })
            } else if (source?.type === 'url' && typeof source.url === 'string' && source.url) {
              imageBlocks.push({ mimeType: 'image/png', dataUrl: source.url })
            } else {
              // 无法识别的图片块（如 file source）保留占位，避免消息整体消失
              textParts.push('[image]')
            }
          }
        }
      }

      // 把 tool_result 回填到先前的 tool_use
      for (const tr of toolResults) {
        const entry = toolCallIndex.get(tr.tool_use_id)
        if (!entry) continue
        entry.toolCall.status = tr.isError ? 'error' : 'completed'
        entry.toolCall.output = tr.output
        entry.toolCall.endTime = ts
      }

      // 引擎正文里带着 UI 附件信封（@"路径" + Attachments/Images 说明块），
      // 历史重建只有这份正文，展示前先剥掉，否则气泡里直接是临时文件路径。
      const parsedPrompt = parseEngineUserPrompt(coordinatorPrompt ?? textParts.join(''))
      if (parsedPrompt.internal) continue
      const userText = parsedPrompt.text
      const promptAttachments = buildPromptFileAttachments(parsedPrompt.fileRefs)

      // 正文里的 @image:"<id>" marker 与 image content block 按出现顺序一一对应。
      // 图片字节直接取 JSONL 里的 base64，不依赖 chat-images 目录是否还留着。
      const imageMarkerIds = [...userText.matchAll(/@image:"([0-9a-f-]+)"/g)].map(m => m[1])
      const imageAttachments: ImageAttachment[] = imageBlocks.map((block, index) => ({
        id: imageMarkerIds[index] ?? crypto.randomUUID(),
        name: 'image',
        type: 'image',
        mimeType: block.mimeType,
        previewUrl: block.dataUrl,
        data: block.dataUrl,
      }))

      // 过滤引擎合成的占位/中断消息，与引擎 isNotEmptyMessage 行为一致：
      // 这些文本对模型可见，但不应渲染成用户气泡。否则历史重建后主时间线会多出
      // "[Request interrupted by user for tool use]"、"(no content)" 等并非用户真实发送的消息。
      if (
        userText === '[Request interrupted by user]' ||
        userText === '[Request interrupted by user for tool use]' ||
        userText === '(no content)'
      ) {
        continue
      }

      // ── 技能/斜杠命令消息恢复 ──
      // 引擎在处理技能调用时，将用户消息以 XML 标签格式写入 JSONL：
      //   <command-message>skill-name</command-message>
      //   <command-name>/skill-name</command-name>
      //   <command-args>user message</command-args>
      // 引擎 UI（UserCommandMessage 组件）将其渲染为 "❯ /skill-name args" 格式。
      // 实时流期间前端保存的 displayLabel 也是 /cmd:"name":kind:source 格式。
      // 但 buildMessagesFromHistory 下方以 '<' 开头的过滤会将此消息误判为合成消息而跳过，
      // 导致重开 GUI 后用户消息气泡消失。此处提取命令名和参数，恢复为可读文本。
      const strippedText = stripSystemReminders(userText)
      if (coordinatorPrompt === null && strippedText.startsWith('<')) {
        // <task-notification> 携带后台任务的终态，供末尾回填 TaskOutput 卡片。
        // 引擎在 coordinator/worker 模式下的字段名是 <task-id>，SDK 事件侧是 task_id。
        const taskNote = strippedText.match(/<task[-_]notification>([\s\S]*?)<\/task[-_]notification>/i)?.[1]
        if (taskNote) {
          const noteTaskId = /<task-id>([\s\S]*?)<\/task-id>/i.exec(taskNote)?.[1].trim()
          const noteStatus = /<status>([\s\S]*?)<\/status>/i.exec(taskNote)?.[1].trim().toLowerCase()
          if (noteTaskId && noteStatus) {
            taskFinalStates.set(noteTaskId, {
              status: noteStatus === 'completed' ? 'completed' : 'failed',
              at: ts,
            })
          }
        }

        // 检查是否是技能/斜杠命令的 metadata 消息
        const cmdMessageMatch = strippedText.match(/<command-message>([\s\S]*?)<\/command-message>/)
        const cmdNameMatch = strippedText.match(/<command-name>([\s\S]*?)<\/command-name>/)
        const cmdArgsMatch = strippedText.match(/<command-args>([\s\S]*?)<\/command-args>/)
        const isSkillFormat = strippedText.includes('<skill-format>true</skill-format>')

        if (cmdMessageMatch || cmdNameMatch) {
          // 本地命令脚手架（模型切换 / CLI 本地命令）不是用户真实输入，恢复时丢弃。
          if (localCommandScaffolding.has(raw)) continue

          // 提取命令名（优先从 command-name 标签，它包含 / 前缀）
          const commandName = cmdNameMatch
            ? cmdNameMatch[1].trim()
            : cmdMessageMatch
              ? `/${cmdMessageMatch[1].trim()}`
              : ''
          const args = cmdArgsMatch ? cmdArgsMatch[1].trim() : ''
          const reconstructed = [commandName, args].filter(Boolean).join(' ')

          if (reconstructed) {
            messages.push({
              id: messageId,
              role: 'user',
              content: reconstructed,
              timestamp: ts,
              ...(isSkillFormat
                ? { metadata: { kind: 'skill-invocation', skillName: cmdMessageMatch?.[1].trim() || '' } }
                : {}),
            })
            lastUserText = reconstructed
            hadRealAssistantSinceLastUser = false
            sawApiErrorSinceLastUser = false
            continue
          }
        }

        // 其他以 '<' 开头的合成消息（非用户真实输入），与引擎 VirtualMessageList 行为一致
        // （computeStickyPromptText：去除 system-reminder 后若以 '<' 开头则不渲染）。
        // 覆盖 <task-notification>（子代理完成通知）、<bash-stdout>、
        // <teammate-message>、<local-command-stdout> 等——它们对模型可见，但不是用户真实输入。
        // 修复：重开会话时子代理输出（<task-notification> 内含 result）被当成用户消息渲染。
        continue
      }

      if (!userText && toolResults.length > 0) continue
      // 纯附件消息（只挂了文件/图片、没打字）也要保留，否则重开后卡片/缩略图消失
      if (!userText && promptAttachments.length === 0 && imageAttachments.length === 0) continue

      // ── 自动重试去重 ──
      // 跳过由 resendForRetry 产生的重复用户消息。判定条件：
      //   文本与上一条保留的 user 消息完全相同
      //   且自上一条 user 消息后出现过 API 错误（429 等可恢复错误），
      //   或自上一条 user 消息后没有任何真实助手回复（超时/进程退出后重试）。
      // 这样既清理重试痕迹，又保留用户在收到真实回复后合法地重复发送相同消息的场景。
      // 纯附件消息正文为空，不参与去重，避免连续两次附件被吞掉。
      if (
        userText &&
        userText === lastUserText &&
        (sawApiErrorSinceLastUser || !hadRealAssistantSinceLastUser)
      ) {
        continue
      }

      // 提取附件（引擎正文里的文件引用 / 旧版 raw.attachments / 图片）
      const attachments: Attachment[] = [...promptAttachments]
      if (Array.isArray(raw.attachments)) {
        for (const att of raw.attachments) {
          if (!att) continue
          if (att.type === 'image' && att.data) {
            imageAttachments.push({
              id: att.id || crypto.randomUUID(),
              name: att.name || 'image',
              type: 'image',
              mimeType: att.mimeType || 'image/png',
              previewUrl: att.previewUrl || '',
              data: att.data,
            })
          } else if (att.path || att.name) {
            if (att.path && attachments.some(existing => existing.path === att.path)) continue
            attachments.push({
              name: att.name || att.path || 'file',
              path: att.path || '',
              isFolder: !!att.isFolder,
            })
          }
        }
      }

      messages.push({
        id: messageId,
        role: 'user',
        content: userText,
        timestamp: ts,
        ...(attachments.length ? { attachments } : {}),
        ...(imageAttachments.length ? { imageAttachments } : {}),
      })
      lastUserText = userText
      hadRealAssistantSinceLastUser = false
      sawApiErrorSinceLastUser = false
      continue
    }

    // ── 助手消息 ────────────────────────────────────────────────────
    if (raw.type === 'assistant' && (subagentMode || !raw.isSidechain) && raw.message?.content) {
      // 跳过引擎写入的 API 错误消息（如 "API Error: 429 rate limit exceeded..."）
      // 这些记录出现在可恢复错误（429/5xx/超时）时，其后紧跟重试产生的重复用户消息。
      // 跳过它们使恢复后的对话历史不包含错误噪音，与实时对话期间用户看到的体验一致
      // （实时期间前端会显示「正在重试」指示器而非错误文本）。
      if (isApiErrorAssistant(raw)) {
        sawApiErrorSinceLastUser = true
        continue
      }

      const content = raw.message.content
      const msgId = typeof raw.message?.id === 'string' && raw.message.id
        ? raw.message.id
        : messageId

      // 检查是否已有同 msgId 的 Message（同一 assistant 回复被拆成多行 JSONL）
      const existingMsg = assistantMsgIndex.get(msgId)

      let textContent = ''
      let reasoningContent = ''
      let reasoningStartTime: number | null = null
      let reasoningEndTime: number | null = null
      const toolCalls: ToolCall[] = []
      const timelineEvents: MessageTimelineEvent[] = []

      const blocks = Array.isArray(content)
        ? content
        : typeof content === 'string'
          ? [{ type: 'text', text: content }]
          : []

      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue

        if (block.type === 'thinking' || block.type === 'redacted_thinking') {
          const thinkingText = block.thinking || block.text || ''
          if (!thinkingText) continue
          if (reasoningStartTime === null) reasoningStartTime = ts
          reasoningContent += thinkingText
          reasoningEndTime = ts
          timelineEvents.push({
            id: crypto.randomUUID(),
            type: 'reasoning',
            timestamp: ts,
            status: 'completed',
            content: thinkingText,
          })
        } else if (block.type === 'text' && typeof block.text === 'string') {
          textContent += block.text
          if (block.text.trim()) {
            timelineEvents.push({
              id: crypto.randomUUID(),
              type: 'text',
              timestamp: ts,
              status: 'completed',
              content: block.text,
            })
          }
        } else if (block.type === 'tool_use' && block.id) {
          // 子代理转录是边写边轮询解析的：尚未等到 tool_result 的 tool_use 可能仍在执行。
          // subagentMode 下先标记 running，待 tool_result 回填 completed/error；
          // 否则 AgentTimeline 会在子代理运行期间把该工具渲染成已完成的绿勾。
          const status = subagentMode ? ('running' as const) : ('completed' as const)
          const tc = {
            id: block.id,
            name: block.name || 'Unknown Tool',
            input: block.input || {},
            status,
            startTime: ts,
            ...(status === 'completed' ? { endTime: ts } : {}),
          }
          toolCalls.push(tc)
          timelineEvents.push({
            id: `tool-${block.id}`,
            type: 'tool_call',
            timestamp: ts,
            status,
            toolCallId: block.id,
          })
        }
      }

      if (existingMsg) {
        // 合并到已有的 Message：追加 text/reasoning/toolCalls/timelineEvents
        if (textContent) {
          existingMsg.content = (existingMsg.content || '') + textContent
        }
        if (reasoningContent) {
          if (existingMsg.reasoning) {
            existingMsg.reasoning.content += reasoningContent
            existingMsg.reasoning.endTime = reasoningEndTime ?? ts
          } else {
            existingMsg.reasoning = {
              content: reasoningContent,
              startTime: reasoningStartTime ?? ts,
              endTime: reasoningEndTime ?? ts,
              isExpanded: false,
            }
          }
        }
        if (toolCalls.length) {
          if (!existingMsg.toolCalls) existingMsg.toolCalls = []
          existingMsg.toolCalls.push(...toolCalls)
        }
        if (timelineEvents.length) {
          if (!existingMsg.timelineEvents) existingMsg.timelineEvents = []
          existingMsg.timelineEvents.push(...timelineEvents)
        }
        for (const tc of toolCalls) {
          toolCallIndex.set(tc.id, { toolCall: tc, messageRef: existingMsg })
        }
        hadRealAssistantSinceLastUser = true
        sawApiErrorSinceLastUser = false
      } else {
        const usage = raw.message?.usage || {}
        const metadata: MessageMetadata = {}
        if (raw.message?.model) metadata.model = raw.message.model
        if (typeof usage.input_tokens === 'number') metadata.inputTokens = usage.input_tokens
        if (typeof usage.output_tokens === 'number') metadata.outputTokens = usage.output_tokens
        if (typeof usage.cache_read_input_tokens === 'number') {
          metadata.cacheReadInputTokens = usage.cache_read_input_tokens
        }
        if (typeof usage.cache_creation_input_tokens === 'number') {
          metadata.cacheCreationInputTokens = usage.cache_creation_input_tokens
        }

        const restored: RestoredMessage = {
          id: msgId,
          role: 'assistant',
          content: textContent,
          timestamp: ts,
          ...(reasoningContent
            ? {
                reasoning: {
                  content: reasoningContent,
                  startTime: reasoningStartTime ?? ts,
                  endTime: reasoningEndTime ?? ts,
                  isExpanded: false,
                },
              }
            : {}),
          ...(toolCalls.length ? { toolCalls } : {}),
          ...(timelineEvents.length ? { timelineEvents } : {}),
          ...(Object.keys(metadata).length ? { metadata } : {}),
        }

        messages.push(restored)
        assistantMsgIndex.set(msgId, restored)

        for (const tc of toolCalls) {
          toolCallIndex.set(tc.id, { toolCall: tc, messageRef: restored })
        }
        hadRealAssistantSinceLastUser = true
        sawApiErrorSinceLastUser = false
      }
      continue
    }

    // ── 队友/侧链消息（可选展示）───────────────────────────────────
    if (raw.type === 'teammate' || raw.isSidechain) {
      const content = raw.message?.content
      let text = ''
      if (typeof content === 'string') {
        text = content
      } else if (Array.isArray(content)) {
        text = content
          .filter((c) => c?.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text)
          .join('\n')
      }
      if (!text.trim()) continue
      const tag = raw.agentName || raw.subagent_type || 'teammate'
      const rawTeammateId = raw?.agentTaskId || raw?.taskId || raw?.agentId || raw?.agentName || raw?.subagent_type || raw?.name || tag
      const teammateId = String(rawTeammateId).trim().toLowerCase().replace(/[^a-z0-9_-]+/gi, '-') || 'teammate'
      const statusStr = String(raw?.status || raw?.state || raw?.event || raw?.subtype || '').toLowerCase()
      const status: 'failed' | 'completed' | 'running' = /fail|error|reject|cancel/.test(statusStr) ? 'failed'
        : /complete|done|finish|success|result/.test(statusStr) ? 'completed'
        : 'running'
      messages.push({
        id: messageId,
        role: 'system',
        content: `[${tag}] ${text}`,
        timestamp: ts,
        metadata: {
          kind: 'teammate-message',
          agentTaskId: teammateId,
          agentName: tag,
          teamName: raw?.teamName || raw?.team_name || raw?.team || 'Agent Team',
          status,
        },
      })
    }
  }

  // ── 后台任务终态回填 ──
  // TaskOutput 的 tool_result 是取数时刻的快照：retrieval_status=timeout 时快照里的
  // <status> 还是 running。转录里后到的 <task-notification> 才是终态，回填到旁挂字段，
  // 快照本身保持不动 —— 那是模型当时看到的内容。
  if (taskFinalStates.size) {
    for (const msg of messages) {
      if (!msg.toolCalls?.length) continue
      for (const tc of msg.toolCalls) {
        if (tc.name !== 'TaskOutput') continue
        const id = typeof tc.input?.task_id === 'string' ? tc.input.task_id : ''
        const final = id ? taskFinalStates.get(id) : undefined
        if (!final) continue
        tc.taskFinalStatus = final.status
        tc.taskFinalAt = final.at
      }
    }
  }

  // 卡片重投影（票 02）：JSONL 正文带着 ` ```schemaJson ` 原文，不投影就会在重载后
  // 把界面画成一段 JSON，卡片也丢了。用与流式同一个纯函数，同一条正文因此拿到同样的
  // 确定性 id —— 前端特有的卡片状态（提交标记等）不在 JSONL 里，由 hydrate 的元数据
  // 合并负责，那份合并要按 id 优先保留已有记录（PRD §5）。
  // 逐块去围栏按块内文本判定：跨块才闭合的围栏会既成卡又在块里留一段可读原文，
  // 与流式期间的表现一致（都以整条正文为准成卡，块内残段按普通代码块显示）。
  for (const msg of messages) {
    if (msg.role !== 'assistant' || typeof msg.id !== 'string' || !msg.id) continue

    const projection = projectGenuiCards(msg.content, msg.id, { final: true })
    if (!projection.cards.length && !projection.fallbacks.length) continue

    msg.content = projection.text
    if (msg.timelineEvents?.length) {
      for (const event of msg.timelineEvents) {
        if (event.type !== 'text' || !event.content) continue
        event.content = projectGenuiCards(event.content, msg.id, { final: true }).text
      }
    }
    msg.metadata = {
      ...msg.metadata,
      ...(projection.cards.length ? { genUiCards: projection.cards } : {}),
      ...(projection.fallbacks.length ? { genUiCardFallbacks: projection.fallbacks } : {}),
    }
  }

  return messages
}

/**
 * 解析子代理（异步 agent）输出文件为内部 Message[]。
 *
 * 子代理输出文件（…/tasks/<agentId>.output 或 subagents/agent-*.jsonl）本身是一份
 * Claude Code JSONL 转录，每条记录都带 isSidechain:true。这里以 subagentMode 让这些
 * sidechain 记录按主对话解析，从而复用 AgentTimeline / 工具卡片 / MarkdownRenderer 渲染，
 * 而不是把整段 JSONL 文本当作一条消息直接展示（即修复“子代理页面显示原始 JSON、未渲染 markdown”）。
 */
export function parseSubagentTranscript(fileContent: string): RestoredMessage[] {
  if (!fileContent) return []
  const records: JsonlRecord[] = []
  for (const line of fileContent.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      records.push(JSON.parse(trimmed))
    } catch {
      // 跳过无法解析的行
    }
  }
  if (records.length === 0) return []
  return buildMessagesFromHistory(keepLastSubagentRun(records), { subagentMode: true })
}

/**
 * 子代理被重跑/续跑时，引擎会把多次运行 **追加** 到同一个输出文件，导致同一任务提示与
 * 助手回复出现多遍（用户报告的“用户/Agent 消息出现两遍”）。
 *
 * 一次运行的起点是「任务提示」用户记录——它的 uuid 由 deriveUUID(parentUuid, 0) 派生，
 * 重跑时父上下文相同故 uuid 相同。据此切分运行：当同一个「提示型」用户 uuid 再次出现，
 * 即视为新一轮运行的开始，只保留最后一轮（内容最完整、最新）。
 *
 * 注意：仅把「文本型」用户记录（content 为字符串，或含 text 块且不含 tool_result）当作提示边界；
 * tool_result 用户记录的 uuid 各不相同，不会误判。多轮对话（SendMessage 追问）的后续提示
 * uuid 不同，也不会被误切。
 */
function keepLastSubagentRun(records: JsonlRecord[]): JsonlRecord[] {
  const isPromptUser = (r: JsonlRecord): boolean => {
    if (!r || r.type !== 'user') return false
    const c = r.message?.content
    if (typeof c === 'string') return c.trim().length > 0
    if (Array.isArray(c)) {
      const hasToolResult = c.some((b) => b?.type === 'tool_result')
      const hasText = c.some((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
      return hasText && !hasToolResult
    }
    return false
  }

  const seen = new Set<string>()
  let lastRunStart = 0
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    if (!isPromptUser(r)) continue
    const uid = typeof r.uuid === 'string' ? r.uuid : ''
    if (!uid) continue
    if (seen.has(uid)) {
      // 同一提示 uuid 再次出现 → 新一轮运行起点
      lastRunStart = i
    } else {
      seen.add(uid)
    }
  }

  return lastRunStart > 0 ? records.slice(lastRunStart) : records
}
