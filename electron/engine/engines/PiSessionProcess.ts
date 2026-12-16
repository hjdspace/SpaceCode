import { EventEmitter } from 'events'
import * as path from 'path'
import * as fs from 'fs'
import * as os from 'os'
import { randomUUID } from 'crypto'
import { app } from 'electron'
import { spawn, type ChildProcess } from 'child_process'
import { StringDecoder } from 'string_decoder'
import type { ProcessStatus } from '../../session/sessionProcess'
import type { EngineSessionConfig, ExtensionDialogAnswer, ExtensionDialogCloseReason, ExtensionDialogMethod, ImageAttachment } from './types'
import { EXTENSION_DIALOG_METHODS, isExpectedDroppedPiEvent, type PiAgentEvent, type PiAgentMessage } from './PiEventMapper'
import { toPiThinkingLevel } from '@/shared/effort'
import { EXTENSION_DIALOG_WATCHDOG_MS } from '@/shared/channels/claudeCode'
import { info, warn, error, debug } from '../../infra/logger'
import { redactArgsForLog } from '../../infra/redactArgs'
import {
  killTree as engineKillTree,
} from '../../session/engineChildProcess'
import { forgetEngineProcess, recordEngineProcess } from '../engineProcessLedger'
import { toBase64ImagePayload } from '../../session/imageContentBlock'
import { engineBlockedError } from '@/shared/engineErrors'
import { readSideTaskContextFile, discardSideTaskContextFile } from '../../session/transcriptDigest'
import { removeTempFiles, writeSessionTempFile } from '../../session/tempArtifacts'
import { detectPiCli, MIN_PI_VERSION } from './piCliResolver'
import {
  PLAN_MODE_ENTER_COMMAND,
  PLAN_MODE_EXIT_COMMAND,
  PLAN_MODE_HELPER_TOOL_MODIFIERS,
  resolvePlanModeExtensionPath,
} from './piPlanModeExtension'
import { resolveSubagentsExtensionPath } from './piSubagentsExtension'
import { findAgentDefinition } from './agentDefinitions'
import { syncPiMcpConfigFromStore } from '../../tools/piMcpProjection'
import { getTodoMcpEntry } from '../../todo/todoMcpServer'
import type { LoopbackMcpEntry } from '../../tools/loopbackMcpServer'
import { getImageGenMcpEntry } from '../../imagegen/imageGenMcpServer'
import { IMAGEGEN_MCP_SERVER_KEY } from '../../imagegen/imageGenTools'
import { getBrowserMcpEntry } from '../../browser/browserMcpServer'
import { getTeamAgentMcpEntry } from '../../team/teamAgentMcpServer'
import { getTeammateMemoryPrompt } from '../../team/agentMemories'
import { TODO_AVAILABILITY_HINT, TODO_MCP_SERVER_KEY } from '@/shared/todoReference'
import { TEAM_AGENT_AVAILABILITY_HINT, TEAM_AGENT_MCP_SERVER_KEY } from '@/shared/teamAgentTools'
import { BROWSER_MCP_SERVER_KEY, BROWSER_AVAILABILITY_HINT } from '@/shared/browserTools'
import { mergeRetrySettings } from './piRetrySettings'

/**
 * compat provider 里每个模型条目的思考能力声明。
 *
 * 这张条目表由宿主手抄，pi 对它没有目录可查，所以 `reasoning` 写什么就是什么。以前一律写
 * `false`，代价是整条深度链路空转：pi 的 `getSupportedThinkingLevels()` 对 `reasoning:false`
 * 直接返回 `["off"]`，于是 `--thinking high` 与 `set_thinking_level` 都被钳回 off，
 * openai-completions 那条发 `reasoning_effort` 的分支永远进不去 —— 界面上那些档位
 * 全是装饰（实测 glm + MaaS 就是这个形态）。
 *
 * 声明为可思考是 wire 中性的：档位关到 off 时 pi 不带 `reasoning_effort`（映射表刻意
 * 不含 `off` 键），只有用户真的选了深度才多这一个字段。而那个字段正是同一条网关在
 * Claude 路径上天天收的（见 proxy/thinkingParams.ts 的实测枚举）。
 *
 * 五档要显式列出：`xhigh` / `max` 在 `getSupportedThinkingLevels` 里只有
 * `thinkingLevelMap` 给出键才算可用，缺了就静默掉两档。
 */
const PI_COMPAT_REASONING_CAPABILITY = {
  reasoning: true,
  thinkingLevelMap: {
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  },
} as const

/** pi RPC `prompt` 帧里的 ImageContent：扁平形状，与 Anthropic 的嵌套 source 不同 */
interface PiImageContent {
  type: 'image'
  data: string
  mimeType: string
}

/**
 * 扩展报自己模式时用的 statusKey。它在 session_start（含恢复）与各次切换上都会发
 * 一帧 setStatus —— 这是宿主唯一能拿到的回执，界面敢不敢说「计划模式已生效」就凭它 (#45)。
 */
const PLAN_MODE_STATUS_KEY = 'plan-mode'

/**
 * `formatStatus` 的六种取值里只有这两种落在 `state.enabled === true` 下。「带 statusText」
 * 不等于在 plan：计划存好或正在实现时报 plan saved / plan implementing，那时写权限是放开的。
 * 把那种文本当成「在 plan」等于在实现阶段不设闸 (#45)。
 */
const PLAN_MODE_ACTIVE_TEXTS = new Set(['plan active', 'plan ready'])
const PLAN_MODE_INACTIVE_TEXTS = new Set(['plan saved', 'plan implementing'])

/** 认不出的文本算「无从核验」(null)：既不声称生效，也不替引擎编一个状态。 */
function planModeStateOfStatus(text: unknown): boolean | null {
  if (typeof text !== 'string' || text.trim() === '') return false
  if (PLAN_MODE_ACTIVE_TEXTS.has(text)) return true
  return PLAN_MODE_INACTIVE_TEXTS.has(text) ? false : null
}

/**
 * pi RPC 的 response 帧（type=response）。字段随命令而变，除 success 外都按可选
 * unknown 读取；调用方用 typeof 守卫收窄自己关心的字段。
 */
interface PiRpcResponse {
  type?: unknown
  id?: unknown
  command?: unknown
  success?: unknown
  error?: unknown
  data?: { sessionFile?: unknown }
  [key: string]: unknown
}

/** ~/.pi/agent/models.json 的最小写入形状：只写本文件关心的字段，其余原样保留。 */
interface PiModelsJson {
  providers: Record<string, {
    name?: string
    api?: string
    baseUrl?: string
    apiKey?: string
    compat?: Record<string, unknown>
    models?: Array<{ id: string; name: string; [key: string]: unknown }>
    [key: string]: unknown
  }>
}

/**
 * pi 发来的扩展 UI 帧：type/id/method 恒有，其余按 method 变化。
 *
 * 其中会 await 宿主回帧的四类（见 PiEventMapper 的 EXTENSION_DIALOG_METHODS）不带
 * toolCallId，挂不上按 toolUseId 索引的现有权限卡片，所以过去宿主一律回 cancelled (#45)；
 * #54 给它们做了专门的卡片，cancelled 退回成「没人可应答时的兜底」而不是默认动作。
 */
/**
 * 扩展 UI 帧按 method 变化，字段实际取值以 pi 的 wire 形状为准；能确定是字符串的
 * （method）保持 string，其余放宽为 unknown 并由调用处的 typeof 守卫收窄。
 */
interface PiExtensionUiRequest {
  type: string
  id?: unknown
  method?: string
  title?: unknown
  message?: unknown
  options?: unknown
  placeholder?: unknown
  prefill?: unknown
  timeout?: unknown
  statusKey?: unknown
  statusText?: unknown
  notifyType?: unknown
}

/** 一条在飞的对话框：pi 停在那儿等 stdin，回之前这一轮不会往下走 */
interface PendingExtensionDialog {
  method: ExtensionDialogMethod
  timer: NodeJS.Timeout
}

/**
 * 日志用的单行摘要。pi 会把整段提问塞进 title（`runRpcConfirmation` 拼的是
 * `title + \n + 正文`），留换行的话一条日志撑成一段，看不出问的是什么。
 */
function previewDialogText(value: unknown): string {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  return flat ? flat.slice(0, 120) : '(none)'
}

/** 等扩展回执的默认时限：实测回执在 ack 之前就到了，这里只兜「扩展没起来」 */
const PLAN_MODE_RECEIPT_TIMEOUT_MS = 5_000

/**
 * 进程首条 prompt 的等待时限。
 *
 * pi 在回 prompt ack 之前要先完成模型表、扩展与直连 MCP 服务器的启动；MCP 扩展自己的
 * 启动等待就有 10s，冷启动实测 40s+。固定 30s 会把一次正常的冷启动判成「引擎卡死」，
 * 用户看到 30 秒后报错，而 pi 随后才真正开始跑 (#45/#54)。
 */
const FIRST_PROMPT_TIMEOUT_MS = 120_000

/** 本进程已经答过 prompt 之后，引擎应当立刻回 ack；30s 还等不到才是真的卡住了。 */
const PROMPT_TIMEOUT_MS = 30_000

export class PiSessionProcess extends EventEmitter {
  readonly sessionId: string
  status: ProcessStatus = 'starting'
  config: EngineSessionConfig

  private _process: ChildProcess | null = null
  private _pendingToolCalls: Set<string> = new Set()
  /** 在飞的扩展对话框，按 pi 给的 id 索引；pi 认这个 id，不认宿主编的任何东西 */
  private _pendingExtensionDialogs: Map<string, PendingExtensionDialog> = new Map()
  private _isProcessing: boolean = false
  // 逐 delta 的高频事件只计数不打印，随下一条低频事件汇总输出（防刷屏）
  private _deltaSuppressedCount: number = 0
  /** 本进程是否已经接过一条 prompt；每次 spawn 都重新经历一次冷启动 */
  private _promptAccepted: boolean = false
  lastActivityAt: number = Date.now()
  private _stdoutDecoder: StringDecoder = new StringDecoder('utf8')
  private _stdoutBuffer: string = ''
  private _stderrBuffer: string = ''
  private readonly _maxStderrBytes = 8 * 1024
  /** 本次 spawn 写下的临时产物；进程退出即回收，重启会重写。 */
  private tempArtifacts: string[] = []

  // RPC request tracking
  private _requestId: number = 0
  private _pendingRequests: Map<string, { resolve: (response: PiRpcResponse) => void; reject: (error: Error) => void }> = new Map()

  /** pi 自己生成的会话文件名：构造时由池注入以接上历史，运行中由 get_state 补记 */
  private _piSessionFile: string | null

  /**
   * 实际 spawn 的那个 pi 的版本，以及它是否满足宿主的能力下限。null = 还没解析过，
   * 或无从核验 —— 界面对 null/false 都不能声称能力可用 (#52)。
   */
  engineVersion: string | null = null
  engineVersionCompatible: boolean | null = null

  /**
   * 这次 spawn 有没有把 plan 模式扩展带上（`--extension` 真的拼进了命令行）。
   * 没带上就没有闸，也没有回执 —— 与「带上了但回执没到」是两件事，分开记才看得出是
   * 装不上还是没生效 (#45)。
   */
  planModeExtensionLoaded = false

  /**
   * 扩展回执的 plan 状态。null = 还没收到过回执，既不能说生效也不能说没生效；
   * 界面上的模式徽章在 null/false 而意图是 plan 时都不得声称只读已生效。
   */
  planModeActive: boolean | null = null

  /**
   * 所选 agent 有没有真的落到这次 spawn 上：null = 本会话没选 agent（不适用），
   * true = 定义正文已作为 `--append-system-prompt` 交给进程，false = 选了但落不上。
   * 界面在 false/null 而意图是某个 agent 时不得声称「正以该 agent 运行」 (#46)。
   */
  agentApplied: boolean | null = null

  /**
   * 这次 spawn 有没有带上子代理扩展。它管「能不能委派」，与 agentApplied 管的
   * 「本会话是谁」是两件事：扩展装不上时人设照样生效，只是不会委派。
   */
  subagentsExtensionLoaded = false

  /**
   * @param resumeSessionFile 由池按历史记录注入的 pi 会话文件；不传则起一个空白会话。
   *   走构造参数而不是 config —— config 要跨 IPC，这个路径只该由主进程决定。
   */
  constructor(sessionId: string, config: EngineSessionConfig, resumeSessionFile?: string) {
    super()
    this.sessionId = sessionId
    this.config = config
    this._piSessionFile = resumeSessionFile ?? null
    debug('PiSessionProcess', `Constructed | sessionId=${sessionId.slice(0, 8)} | cwd=${config.cwd} | provider=${config.provider} | model=${config.model}${resumeSessionFile ? ` | resume=${resumeSessionFile}` : ''}`)
  }

  async start(): Promise<void> {
    this.status = 'starting'
    // 每次 spawn 重新算：上一次进程收到的回执不能替这一次说话（挂起→恢复走的就是这里）
    this.planModeActive = null
    this._promptAccepted = false
    // 上一代进程的对话框不属于这一代：pi 恢复后不会重发那些帧，留着就是张答不了的卡。
    // 正常路径上 suspend/kill 已经结过账，这里扫的是「没结干净」的那种。
    this.cancelPendingExtensionDialogs('process_restart')

    try {
      this.cleanupTempArtifacts()
      const cliPath = this.resolveCliPath()
      const baseArgs = this.buildArgs()
      const spawnArtifacts = this.tempArtifacts.slice()
      const env = { ...process.env, ...this.buildEnv() }

      // 面板里的 MCP 配置要落到 pi 读得到的地方。pi 没有 `--mcp-config`，用户级
      // mcp.json 是唯一入口，所以这份投影必须在这台进程 spawn 之前完成 ——
      // 和下面 models.json 同理：进程实际加载的就是磁盘上这一刻的内容 (#53)。
      //
      // #95：disableMcp 的会话不投影 —— 不写盘，并在 buildArgs 里传 --no-mcp，
      // 即使磁盘上已有别的会话投影过的 mcp.json，本进程也不加载 MCP。
      if (!this.config.disableMcp) this.projectMcpConfig()

      // 重试预算也要在 spawn 前落到磁盘：pi 只在启动时读一次 settings.json，
      // 429 等限速的内部退避（auto_retry_* 事件）全靠这份预算撑住 (#69)。
      this.projectRetrySettings()

      // Determine spawn command based on what resolveCliPath returned
      let command: string
      let spawnArgs: string[]
      let launcherEnv: Record<string, string> | undefined

      if (cliPath === 'pi') {
        // Global `pi` CLI command — it brings its own runtime
        command = 'pi'
        spawnArgs = ['--mode', 'rpc', ...baseArgs]
      } else {
        // Direct path to cli.js — prefer ELECTRON_RUN_AS_NODE over bun.
        // Bun may buffer stdout in chunk mode, causing streaming events to be delayed
        // until the buffer fills or the process exits. Node.js (ELECTRON_RUN_AS_NODE)
        // flushes stdout on each \n, which is required for real-time RPC events.
        command = process.execPath
        spawnArgs = [cliPath, '--mode', 'rpc', ...baseArgs]
        launcherEnv = { ELECTRON_RUN_AS_NODE: '1' }
        info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Using ELECTRON_RUN_AS_NODE | execPath=${process.execPath} | entry=${cliPath}`)
      }

      const spawnEnv = launcherEnv ? { ...env, ...launcherEnv } : env

      info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Starting Pi RPC process | command=${command} | args=${redactArgsForLog(spawnArgs).join(' ')} | envKeys=${launcherEnv ? Object.keys(launcherEnv).join(',') : '(none)'}`)

      this._process = spawn(command, spawnArgs, {
        cwd: this.config.cwd,
        env: spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      // 台账：崩溃 / 被强杀时 before-quit 不会执行，只有这份记录能让下次启动
      // 找到并清掉这个 CLI（Windows 上父进程死亡不带走子进程）。pid 存成局部量，
      // exit 闭包不能再去读可能已被置空的 this._process。
      const procPid = this._process.pid
      if (procPid) {
        recordEngineProcess({ pid: procPid, sessionId: this.sessionId, startedAtMs: Date.now(), engine: 'pi' })
      }

      this._process.stdout?.on('data', (data: Buffer | string) => {
        this._stdoutBuffer += typeof data === 'string' ? data : this._stdoutDecoder.write(data)

        while (true) {
          const newlineIndex = this._stdoutBuffer.indexOf('\n')
          if (newlineIndex === -1) break

          const line = this._stdoutBuffer.slice(0, newlineIndex)
          this._stdoutBuffer = this._stdoutBuffer.slice(newlineIndex + 1)

          if (!line.trim()) continue
          try {
            const event = JSON.parse(line)
            this.handleAgentEvent(event)
          } catch {
            debug('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] stdout: ${line}`)
          }
        }
      })

      this._process.stderr?.on('data', (data: Buffer) => {
        const chunk = data.toString()
        // Keep a bounded tail of stderr so we can surface it if the process dies
        this._stderrBuffer = (this._stderrBuffer + chunk).slice(-this._maxStderrBytes)
        for (const line of chunk.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed) continue
          warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] stderr: ${trimmed}`)
        }
      })

      this._process.on('exit', (code, signal) => {
        removeTempFiles(spawnArtifacts)
        forgetEngineProcess(procPid)
        info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Process exited with code ${code}${signal ? ` | signal=${signal}` : ''}`)
        this.status = 'exited'
        this._isProcessing = false

        // Reject any pending RPC requests so callers fail fast instead of waiting for timeout
        if (this._pendingRequests.size > 0) {
          const stderrTail = this._stderrBuffer.trim()
          const baseMessage = `Pi RPC process exited with code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}`
          const message = stderrTail
            ? `${baseMessage}: ${stderrTail.split(/\r?\n/).slice(-5).join(' | ')}`
            : baseMessage
          for (const pending of this._pendingRequests.values()) {
            try { pending.reject(new Error(message)) } catch {}
          }
          this._pendingRequests.clear()
        }

        // 进程没了，还没答的对话框就永远收不到回帧：先收账再发 exit，
        // 否则界面留着一张谁也点不动的卡片，而扩展那侧早就散了 (#54)。
        this.cancelPendingExtensionDialogs('process_exit')

        // 进程都没了，在飞的工具不可能再回报结果：不清掉的话这条会话
        // 永远 canSafelySuspend()=false，空闲回收对它彻底失效（Claude 侧同源 bug）。
        this._pendingToolCalls.clear()

        this.emit('exit', code, signal, this._stderrBuffer.trim())
      })

      this._process.on('error', (err) => {
        removeTempFiles(spawnArtifacts)
        error('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Process error`, err)
        this.status = 'exited'
        this.emit('error', err)
      })

      // Wait a moment for process to start
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          if (this._process && !this._process.killed) {
            resolve()
          } else {
            reject(new Error('Process failed to start'))
          }
        }, 500)

        this._process?.on('error', (err) => {
          clearTimeout(timeout)
          reject(err)
        })

        this._process?.on('exit', (code, signal) => {
          clearTimeout(timeout)
          const stderrTail = this._stderrBuffer.trim()
          const baseMessage = `Process exited early with code ${code}${signal ? ` (signal ${signal})` : ''}`
          const message = stderrTail
            ? `${baseMessage}: ${stderrTail.split(/\r?\n/).slice(-5).join(' | ')}`
            : baseMessage
          reject(new Error(message))
        })
      })

      this.status = 'idle'
      this.lastActivityAt = Date.now()
      info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] RPC process started successfully`)
    } catch (err) {
      this.cleanupTempArtifacts()
      this.status = 'exited'
      error('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Failed to start RPC process`, err)
      this.emit('error', err)
      throw err
    }
  }

  /** 侧边任务快照只随本进程首条 prompt 注入一次；进程重建后不重复（历史里已带）。 */
  private sideTaskContextConsumed = false

  async sendMessage(content: string, images?: ImageAttachment[]): Promise<void> {
    if (!this._process || this.status === 'exited') {
      throw engineBlockedError(this.sessionId, {
        reason: 'session-not-active',
        detail: `Session ${this.sessionId} has no active process`,
        context: { engine: 'pi', operation: 'sendMessage' },
      })
    }

    this.status = 'active'
    this._isProcessing = true
    this.lastActivityAt = Date.now()

    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Sending prompt | contentLen=${content.length} | images=${images?.length || 0}`)

    // 图片按 pi 的 ImageContent 内联进 prompt 帧。走 `@"路径"` → Read 那条链时，
    // 非 Anthropic 网关会把 Read 结果里的 image block 整块丢掉，模型只拿到路径拿不到像素。
    const inlineImages: PiImageContent[] = []
    let imageRefs = ''
    if (images && images.length > 0) {
      let uploadDir: string | null = null
      for (const img of images) {
        const payload = toBase64ImagePayload(img)
        if (payload) {
          inlineImages.push({ type: 'image', data: payload.data, mimeType: payload.mediaType })
          continue
        }
        // 内联不了的类型（BMP/SVG/HEIC 等）退回文件路径引用，至少维持原有的可见性
        try {
          uploadDir ??= this.getUploadDir()
          const savedPath = this.saveImageToTemp(img, uploadDir)
          imageRefs += `@"${savedPath}" `
        } catch (err) {
          error('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Failed to save image: ${img.name}`, err)
        }
      }
    }

    // 构建最终消息内容，添加 @-引用前缀
    let finalContent = content
    // 侧边任务上下文继承：首条 prompt 把主会话 transcript 快照包在用户问题前面
    // （注入式而非 fork）。读取后即清除 config 上的路径 —— 进程级一次性，进程重建
    // 不重复注入（--session 接续的历史里首条已带快照）。prompt 被拒时回滚，下一条补注入。
    let injectedContextPath: string | null = null
    if (!this.sideTaskContextConsumed) {
      this.sideTaskContextConsumed = true
      const contextPath = this.config.sideTaskContextPath
      delete this.config.sideTaskContextPath
      if (contextPath) {
        const contextBlock = readSideTaskContextFile(contextPath)
        if (contextBlock) {
          finalContent = `${contextBlock}\n\n---\n\n${finalContent}`
          injectedContextPath = contextPath
          info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Side task context injected | len=${contextBlock.length}`)
        } else {
          warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Side task context file unreadable | path=${contextPath}`)
        }
      }
    }
    if (imageRefs) {
      // 在已包裹（或原始）的正文前加引用前缀，而不是拿原始 content 重建 —— 否则会把上面的快照丢掉
      finalContent = `${imageRefs}${finalContent || 'Please analyze the attached images.'}`.trim()
    }
    if (inlineImages.length > 0 && !finalContent) {
      finalContent = 'Please analyze the attached images.'
    }

    try {
      const response = await this.rpcRequest(
        this._process,
        {
          type: 'prompt',
          message: finalContent,
          // Pi 在 run 进行中收到不带该字段的 prompt 帧会直接抛
          // "Agent is already processing..."，这条消息就被引擎丢掉了 —— 而宿主此时
          // 往往已经因为一次 429 结算了 turn，两边对「引擎是否在跑」的判断并不一致。
          // followUp 让引擎排到当前 run 之后再执行；引擎空闲时该字段被忽略。
          streamingBehavior: 'followUp',
          ...(inlineImages.length > 0 ? { images: inlineImages } : {}),
        },
        this._promptAccepted ? PROMPT_TIMEOUT_MS : FIRST_PROMPT_TIMEOUT_MS,
        'Timeout waiting for prompt response',
      )
      // 拿到 response 就说明进程已经过了冷启动，后面的 prompt 不必再等两分钟
      this._promptAccepted = true

      if (!response.success) {
        this.status = 'idle'
        this._isProcessing = false
        throw new Error(String(response.error || 'Prompt failed'))
      }

      info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Prompt accepted`)
      // 注入已落地：快照使命完成，清理临时文件
      if (injectedContextPath) discardSideTaskContextFile(injectedContextPath)
    } catch (err) {
      if (injectedContextPath) {
        // prompt 未被引擎接受：回滚一次性标记与路径，下一条消息补注入
        this.sideTaskContextConsumed = false
        this.config.sideTaskContextPath = injectedContextPath
      }
      this.status = 'idle'
      this._isProcessing = false
      error('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Prompt failed`, err)
      throw err
    }
  }

  private getUploadDir(): string {
    const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
    const uploadDir = path.join(configDir, 'uploads', this.sessionId)
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true })
    }
    return uploadDir
  }

  private saveImageToTemp(img: ImageAttachment, uploadDir: string): string {
    const matches = img.data.match(/^data:([^;]+);base64,(.+)$/)
    if (!matches) {
      throw new Error('Invalid image data format')
    }
    
    const mimeType = matches[1]
    const base64Data = matches[2]
    
    const ext = this.getExtensionFromMimeType(mimeType) || 'png'
    const fileName = `${randomUUID()}-${img.name.replace(/[^a-zA-Z0-9.-]/g, '_')}.${ext}`
    const filePath = path.join(uploadDir, fileName)
    
    const buffer = Buffer.from(base64Data, 'base64')
    fs.writeFileSync(filePath, buffer)
    
    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Image saved | name=${img.name} | path=${filePath}`)
    return filePath
  }

  private getExtensionFromMimeType(mimeType: string): string | null {
    const mimeToExt: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/gif': 'gif',
      'image/bmp': 'bmp',
      'image/webp': 'webp',
      'image/svg+xml': 'svg',
    }
    return mimeToExt[mimeType] || null
  }

  async abort(): Promise<void> {
    if (!this._process) return

    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Aborting current operation`)
    try {
      // 先关对话框再发 abort：pi 的 session.abort() 内部 await waitForIdle()，而这一轮
      // 很可能正卡在某张对话框上 —— 顺序反过来就是拿 abort 去等一张已经没人要答的卡。
      // 扩展那侧的 select 也带 signal，abort 会把它解成取消，所以这里同时是结自己的账。
      this.cancelPendingExtensionDialogs('aborted')
      // 等 ack 而不是写完就算停：pi 的 session.abort() 内部 await waitForIdle()，
      // acked 才代表这一轮真的一次性收尾了。自动重试靠它在重发前串行，
      // 否则重发会撞上还在拆解的 run。超时与进程退出只告警，维持尽力而为的语义。
      await this.rpcRequest(this._process, { type: 'abort' }, 10_000, 'Timeout waiting for abort response')
    } catch (err) {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Abort failed`, err)
    }
  }

  async setThinkingLevel(level: string): Promise<void> {
    if (!this._process) {
      // 子进程已经没了：这条设置谁都收不到。静默 return 会让上层以为"已下发"，
      // 界面就停在一个从没生效的开关上。
      throw new Error(`Pi session ${this.sessionId.slice(0, 8)} has no running process to apply thinking level`)
    }

    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Setting thinking level | level=${level}`)
    try {
      const message = JSON.stringify({ type: 'set_thinking_level', level }) + '\n'
      this._process.stdin?.write(message)
    } catch (err) {
      // 写不进去就是没生效，别降级成 warn 冒充成功。
      throw new Error(`Failed to write set_thinking_level to pi: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * 运行中换模型：pi 的 RPC 有 `set_model`，它会把选择写进本会话历史（`model_change`），
   * 下一轮就用新模型 —— 不需要把进程杀掉重来。
   *
   * 只在快照里认得这个模型时才可能成功：compat provider 的可用清单由 spawn 前那次
   * models.json 写入决定（见 compatRegistrableModelIds），所以没登记过的 id 会拿到
   * `Model not found`。这条错误必须原样抛出去 —— 上层据此决定是回落到重启，
   * 抹平成 resolve() 等于告诉用户「已经换过去了」。
   */
  async setModel(modelId: string): Promise<void> {
    const proc = this._process
    if (!proc || this.status === 'exited') {
      throw new Error(`Pi session ${this.sessionId.slice(0, 8)} has no running process to apply model`)
    }

    const provider = this.spawnProviderName()
    const id = this.stripProviderPrefix(modelId)
    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Switching model | provider=${provider || '(default)'} | model=${id}`)

    const frame: Record<string, unknown> = { type: 'set_model', modelId: id }
    if (provider) frame.provider = provider

    const response = await this.rpcRequest(proc, frame, 10_000, 'Timeout waiting for set_model response')
    if (response?.success === false) {
      throw new Error(String(response.error || 'set_model failed'))
    }
  }

  /**
   * 写一帧 RPC 并按 id 等它的 response。进程在等待期间退出时由 exit 处理器统一 reject。
   */
  private rpcRequest(
    proc: ChildProcess,
    command: Record<string, unknown>,
    timeoutMs: number,
    timeoutMessage: string,
  ): Promise<PiRpcResponse> {
    const id = `req_${++this._requestId}`
    return new Promise<PiRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingRequests.delete(id)
        reject(new Error(timeoutMessage))
      }, timeoutMs)

      this._pendingRequests.set(id, {
        resolve: (response) => {
          clearTimeout(timer)
          resolve(response)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })

      proc.stdin?.write(JSON.stringify({ id, ...command }) + '\n')
    })
  }

  /**
   * 进出 plan 模式。扩展没有启动旗子（README: "There is no startup flag."），只能发它的
   * `/plan` 子命令；命令帧由 pi 直接执行，不进模型也不写历史。
   *
   * ack 只说明「命令被接住了」，模式到底生效没有得看扩展发的 setStatus 回执 —— 切换要求
   * 跑在空档，正跑着的时候 ack 照样是 handled 而回执不会来。等不到就返回 false，
   * 由调用方 fail closed，不能拿 ack 当生效 (#45)。
   */
  async setPlanMode(active: boolean): Promise<boolean> {
    const proc = this._process
    if (!proc || this.status === 'exited') {
      throw new Error(`Pi session ${this.sessionId.slice(0, 8)} has no running process to apply plan mode`)
    }
    if (!this.planModeExtensionLoaded) {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Plan mode requested on a process without the extension | active=${active}`)
      return false
    }

    const message = active ? PLAN_MODE_ENTER_COMMAND : PLAN_MODE_EXIT_COMMAND
    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Switching plan mode | command=${message}`)
    await this.rpcRequest(proc, { type: 'prompt', message, streamingBehavior: 'followUp' }, 30_000, `Timeout waiting for ${message}`)

    const applied = await this.waitForPlanModeReceipt(active)
    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Plan mode receipt | requested=${active} | applied=${applied}`)
    return applied
  }

  /** 等扩展把模式改成期望值；进程退出或超时都算没生效。 */
  private waitForPlanModeReceipt(expected: boolean): Promise<boolean> {
    if (this.planModeActive === expected) return Promise.resolve(true)

    return new Promise((resolve) => {
      const finish = (value: boolean) => {
        clearTimeout(timer)
        this.off('planModeState', onState)
        this.off('exit', onExit)
        resolve(value)
      }
      const onState = (state: boolean | null) => {
        if (state === expected) finish(true)
      }
      const onExit = () => finish(false)
      const timer = setTimeout(() => finish(false), PLAN_MODE_RECEIPT_TIMEOUT_MS)

      this.on('planModeState', onState)
      this.on('exit', onExit)
    })
  }

  /**
   * 登记一条在飞对话框，等渲染层应答（docs/rpc-extension-ui.md）。
   *
   * pi 侧 `await` 这一帧，宿主不回它这一轮就永远停在这儿 —— #45 为了不挂死，这里改成
   * 了一律立刻回 cancelled。#54 补上了真能应答的卡片，于是「立刻取消」退回它该在的位置：
   * 只在确实没人能答时兜底。带 timeout 的帧按 pi 给的时长收（它自己会在那一刻解成
   * undefined/false），没给的按宿主看门狗收，两条路都从 closeExtensionDialog 走。
   */
  private openExtensionDialog(event: PiExtensionUiRequest): void {
    if (!event.method || !EXTENSION_DIALOG_METHODS.has(event.method)) return
    const dialogId = event.id
    if (typeof dialogId !== 'string' || !dialogId) {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Extension dialog request without an id | method=${event.method}`)
      return
    }

    const piTimeoutMs = typeof event.timeout === 'number' && event.timeout > 0 ? event.timeout : null
    const timer = setTimeout(() => {
      // pi 给了时长 = 它自己也会在那一刻解掉，卡片算「超时」；没给 = 没人应答，宿主兜底
      this.closeExtensionDialog(dialogId, piTimeoutMs ? 'timeout' : 'watchdog')
    }, piTimeoutMs ?? EXTENSION_DIALOG_WATCHDOG_MS)
    // 别让一张没人答的卡把事件循环按住；可选调用是因为测试里换的是假计时器
    timer.unref?.()

    this._pendingExtensionDialogs.set(dialogId, { method: event.method as ExtensionDialogMethod, timer })
    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Extension dialog opened | method=${event.method} | closesIn=${piTimeoutMs ? `${piTimeoutMs}ms (pi)` : `${EXTENSION_DIALOG_WATCHDOG_MS}ms (host)`} | title=${previewDialogText(event.title)}`)
  }

  /**
   * 用户答了一条对话框。id 不认识必须抛 —— 界面靠这次失败把卡片退回可重试态，
   * 静默返回等于谎报「已经答上了」。
   */
  respondExtensionDialog(dialogId: string, answer: ExtensionDialogAnswer): void {
    if (!this._pendingExtensionDialogs.has(dialogId)) {
      throw new Error(`No pending extension dialog id=${dialogId} in pi session ${this.sessionId.slice(0, 8)}`)
    }
    if (!this._process?.stdin?.writable) {
      throw new Error(`Cannot answer extension dialog id=${dialogId}: pi stdin is not writable (session ${this.sessionId.slice(0, 8)})`)
    }
    this.closeExtensionDialog(dialogId, answer.kind === 'cancel' ? 'cancelled' : 'answered', answer)
  }

  /** 收掉一条对话框并写回帧；`reason` 决定写的是用户给的值还是 cancelled */
  private closeExtensionDialog(dialogId: string, reason: ExtensionDialogCloseReason, answer?: ExtensionDialogAnswer): void {
    const dialog = this._pendingExtensionDialogs.get(dialogId)
    if (!dialog) return
    clearTimeout(dialog.timer)
    this._pendingExtensionDialogs.delete(dialogId)

    const frame: Record<string, unknown> = { type: 'extension_ui_response', id: dialogId }
    if (reason === 'answered' && answer?.kind === 'value') frame.value = answer.value
    else if (reason === 'answered' && answer?.kind === 'confirmed') frame.confirmed = answer.confirmed
    // 没答（取消 / 超时 / 进程没了）一律 cancelled：扩展侧拿到 undefined/false，
    // 等价于「没批准」，fail-closed 的语义和 #45 定下来时一致
    else frame.cancelled = true
    this.writeFrame(frame)

    this.emit('extension_dialog_closed', { dialogId, method: dialog.method, reason })
    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Extension dialog closed | method=${dialog.method} | reason=${reason}`)
  }

  /**
   * 进程不在了，在飞的对话框永远等不到回帧：逐条关掉，卡片随之退场。
   * 调用时机要紧 —— 得在拆 stdin、摘事件处理器之前，否则补的那帧只写在空气里，
   * 而界面留着一张谁也点不动的卡。
   */
  cancelPendingExtensionDialogs(reason: ExtensionDialogCloseReason): void {
    for (const dialogId of Array.from(this._pendingExtensionDialogs.keys())) {
      this.closeExtensionDialog(dialogId, reason)
    }
  }

  /**
   * 往子进程 stdin 写一帧。写不进去（进程已没、stdin 已关）返回 false 而不抛，
   * 由调用方决定是当失败上报还是当作没送到。
   */
  private writeFrame(frame: Record<string, unknown>): boolean {
    const stdin = this._process?.stdin
    if (!stdin?.writable) return false
    stdin.write(JSON.stringify(frame) + '\n')
    return true
  }

  /**
   * 扩展用 setStatus('plan-mode') 报它自己的模式，取值见 PLAN_MODE_ACTIVE_TEXTS。
   * session_start（含挂起后恢复）也会发一帧，所以这一路同时覆盖「重启后接上的状态」。
   */
  private trackPlanModeReceipt(event: PiExtensionUiRequest): void {
    if (event.method !== 'setStatus' || event.statusKey !== PLAN_MODE_STATUS_KEY) return

    const active = planModeStateOfStatus(event.statusText)
    if (active === this.planModeActive) return

    this.planModeActive = active
    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Plan mode receipt | active=${active ?? '(unrecognized)'} | text=${event.statusText ?? '(cleared)'}`)
    this.emit('planModeState', active)
  }

  /**
   * 向在飞的进程要一次 get_state 并记下它的会话文件。
   * 拿不到不影响本轮，只是恢复时退回到「新会话」——不阻塞挂起。
   *
   * 超时由调用方定：挂起路径要快，进程刚起来那次的探测可以等久一些 ——
   * pi 装载扩展与模型表可能就要十几秒，这一趟问早了只会白问。
   */
  async captureSessionFile(timeoutMs = 3000): Promise<void> {
    if (!this._process) return
    try {
      const response = await this.rpcRequest(this._process, { type: 'get_state' }, timeoutMs, 'Timeout waiting for session state')
      const sessionFile = response?.data?.sessionFile
      if (response?.success && typeof sessionFile === 'string' && sessionFile) {
        this._piSessionFile = sessionFile
        info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Recorded Pi session file | ${sessionFile}`)
      } else {
        warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] get_state returned no sessionFile | success=${response?.success}`)
      }
    } catch (err) {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Failed to capture Pi session file`, err)
    }
  }

  getPiSessionFile(): string | null {
    return this._piSessionFile
  }

  async suspend(): Promise<void> {
    if (!this._process) return

    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Suspending | pendingTools=${this._pendingToolCalls.size} | pendingDialogs=${this._pendingExtensionDialogs.size}`)

    // 状态先行置位：suspend 在池里是 fire-and-forget，多等一次 get_state 期间
    // 不能让别人把这条会话当成还在跑的进程复用掉。
    this.status = 'suspended'
    const proc = this._process
    await this.captureSessionFile()
    // 在 stdin 关掉之前把在飞的对话框结掉：回帧要写进这条管道，晚一步就只写在空气里。
    // 恢复后 pi 不会重发这些帧，所以它们是随这次挂起一起过期了，不是「用户拒了」。
    this.cancelPendingExtensionDialogs('suspended')
    // 挂起 = 主动收掉进程：台账立刻注销，别等异步 exit（更别让下次启动再杀一遍）
    forgetEngineProcess(proc.pid)
    proc.stdin?.end()
    this._process = null
  }

  async resume(): Promise<void> {
    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Resuming session`)
    await this.start()
  }

  async kill(): Promise<void> {
    // 先结对话框账再拆进程：这会儿 stdin 还能写，cancelled 送得出去；
    // 底下那个 exit 监听器随后也会扫一遍，map 已空，重复调用没有副作用。
    this.cancelPendingExtensionDialogs('process_exit')
    if (this._process) {
      // 先注销再拆树：pid 为 null 时 forget 本身是空操作
      forgetEngineProcess(this._process.pid)
      engineKillTree(this._process, `PiSessionProcess[${this.sessionId.slice(0, 8)}]`)
      this._process = null
    }
    this.status = 'exited'
    this._isProcessing = false
    this._pendingToolCalls.clear()
    this.cleanupTempArtifacts()
  }

  private cleanupTempArtifacts(): void {
    if (this.tempArtifacts.length === 0) return
    removeTempFiles(this.tempArtifacts)
    this.tempArtifacts = []
  }

  canSafelySuspend(): boolean {
    // 有对话框在飞时不算「安全」：pi 正卡在 await 上等这一帧，池把它挂起等于
    // 把还没出口的问题连人带卡一起撕掉，而 evictIfNeeded 是趁你不注意时发生的。
    return this._pendingToolCalls.size === 0 && this._pendingExtensionDialogs.size === 0 && !this._isProcessing
  }

  getPendingToolCount(): number {
    return this._pendingToolCalls.size
  }

  isRunning(): boolean {
    return this._process !== null && this.status !== 'exited' && this.status !== 'suspended'
  }

  private handleAgentEvent(event: PiAgentEvent): void {
    this.lastActivityAt = Date.now()

    // Check if this is a response to a pending request
    if (event.type === 'response' && typeof event.id === 'string' && event.id && this._pendingRequests.has(event.id)) {
      const pending = this._pendingRequests.get(event.id)!
      this._pendingRequests.delete(event.id)
      pending.resolve(event)
      debug('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] RPC response | command=${event.command} | success=${event.success}`)
      return
    }

    // 逐 delta 的高频事件（thinking/text/tool 流式片段）逐条打印会刷屏：只计数，
    // 随下一条低频事件汇总一次（回合收尾的 agent_end 必然落到这条路径）。
    const isStreamDelta = event.type === 'message_update'
      ? !!event.assistantMessageEvent?.type?.endsWith('_delta')
      : event.type === 'tool_execution_update'
    if (isStreamDelta) {
      this._deltaSuppressedCount++
    } else if (!isExpectedDroppedPiEvent(event)) {
      // 预期丢弃的噪音帧（turn 生命周期、system 消息框架等）不打日志，见 PiEventMapper
      const suppressed = this._deltaSuppressedCount
      this._deltaSuppressedCount = 0
      // type-assertion: 日志按对象帧读取；wire 畸形字符串帧时字段为 undefined，与 any 时代一致
      const msgForLog = event.message as PiAgentMessage | undefined
      info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Agent event | type=${event.type}${event.assistantMessageEvent ? ` | subType=${event.assistantMessageEvent.type}` : ''}${msgForLog ? ` | msgRole=${msgForLog.role} | msgContentLen=${Array.isArray(msgForLog.content) ? msgForLog.content.length : typeof msgForLog.content === 'string' ? msgForLog.content.length : -1}` : ''}${suppressed > 0 ? ` | suppressedDeltas=${suppressed}` : ''}`)
    }

    if (event.type === 'response') {
      debug('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] RPC response | command=${event.command} | success=${event.success}`)
      return
    }

    if (event.type === 'extension_ui_request') {
      // notify 是 fire-and-forget，PiEventMapper 不往渲染层送；但扩展拒绝 plan 的
      // 原因往往只在这里说一句（helper 工具不可用、正在跑回合等），丢了就只剩
      // 宿主那句「没有回执」，用户和日志都看不出为什么 (#45)。
      if (event.method === 'notify') {
        info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Extension notify | level=${event.notifyType ?? 'info'} | ${previewDialogText(event.message)}`)
      }
      this.trackPlanModeReceipt(event)
      this.openExtensionDialog(event)
      debug('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Extension UI request | method=${event.method}`)
      this.emit('message', event)
      return
    }

    if (event.type === 'agent_end') {
      this.status = 'idle'
      this._isProcessing = false
    } else if (event.type === 'agent_start') {
      this.status = 'active'
      this._isProcessing = true
    }

    if (event.type === 'tool_execution_start') {
      this._pendingToolCalls.add(event.toolCallId!)
    } else if (event.type === 'tool_execution_end') {
      this._pendingToolCalls.delete(event.toolCallId!)
    }

    this.emit('message', event)
  }

  /**
   * 解析这次真正该 spawn 哪个 pi，并把它的版本记到会话上。
   *
   * 不可用就直接抛：宁可会话起不来，也不能让「界面说可用、进程其实是另一个引擎」跑下去。
   * 候选序列与版本判定都收在 piCliResolver —— PiEngine 的可用性走同一个函数，两边不可能再
   * 各算一套 (issue #52)。
   */
  private resolveCliPath(): string {
    const cli = detectPiCli()
    this.engineVersion = cli.version
    this.engineVersionCompatible = cli.available

    if (!cli.entry || !cli.available) {
      const detail = cli.reason === 'version-too-old'
        ? `pi ${cli.version} is below the required ${MIN_PI_VERSION}`
        : cli.reason === 'version-unknown'
          ? 'the pi version could not be verified'
          : app.isPackaged
            ? 'the bundled pi shipped with this build is missing'
            : 'no pi CLI found'
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Pi unavailable | reason=${cli.reason} | ${detail}`)
      throw engineBlockedError(this.sessionId, {
        reason: 'engine-unavailable',
        detail: `Pi engine is not usable: ${detail}`,
        context: { engine: 'pi', availabilityReason: cli.reason, version: cli.version },
      })
    }

    return cli.entry
  }

  /**
   * Map well-known OpenAI-compatible base URLs to their canonical pi-ai provider id.
   * SpaceCode's UI commonly sets `provider=openai` together with a custom baseUrl when
   * the user is actually talking to OpenRouter / DeepSeek / Groq / etc. The pi CLI
   * resolves models by provider name, so we need to map the baseUrl back to the
   * provider that pi-ai knows about.
   *
   * Returns undefined when the baseUrl is not a recognized alternate backend so the
   * caller can keep the original provider value.
   */
  private detectProviderFromBaseUrl(baseUrl: string | undefined): string | undefined {
    if (!baseUrl) return undefined
    const lower = baseUrl.toLowerCase()
    const table: Array<[RegExp, string]> = [
      [/openrouter\.ai/, 'openrouter'],
      [/api\.deepseek\.com/, 'deepseek'],
      [/api\.groq\.com/, 'groq'],
      [/api\.x\.ai/, 'xai'],
      [/api\.cerebras\.ai/, 'cerebras'],
      [/api\.moonshot\.ai/, 'moonshotai'],
      [/api\.moonshot\.cn/, 'moonshotai-cn'],
      [/api\.minimax\.io/, 'minimax'],
      [/api\.minimaxi\.com/, 'minimax-cn'],
      [/api\.mistral\.ai/, 'mistral'],
      [/ai-gateway\.vercel\.sh/, 'vercel-ai-gateway'],
      [/api\.fireworks\.ai/, 'fireworks'],
      [/api\.z\.ai/, 'zai'],
      [/generativelanguage\.googleapis\.com/, 'google'],
      [/api\.anthropic\.com/, 'anthropic'],
    ]
    for (const [re, provider] of table) {
      if (re.test(lower)) return provider
    }
    return undefined
  }

  /**
   * Resolve the effective provider we should pass to the pi CLI.
   * Preference order:
   *   1. Provider inferred from baseUrl (handles openai-compatible backends like OpenRouter)
   *   2. Explicitly configured provider
   *   3. undefined (let pi pick a default)
   */
  private resolveEffectiveProvider(): string | undefined {
    const fromBaseUrl = this.detectProviderFromBaseUrl(this.config.baseUrl)
    if (fromBaseUrl) return fromBaseUrl
    const raw = this.config.provider?.toLowerCase().trim()
    if (!raw) return undefined
    return raw
  }

  private buildEnv(): Record<string, string> {
    const env: Record<string, string> = {}
    const provider = this.resolveEffectiveProvider()

    if (this.config.apiKey) {
      if (this.shouldUseCompatProvider()) {
        // The compat provider references "$OPENAI_API_KEY" in models.json, so Pi CLI
        // reads the key from this env var. pi >=0.77 resolves a bare "OPENAI_API_KEY"
        // as a literal instead (only $NAME / ${NAME} are env references now), which
        // would authenticate with the string "OPENAI_API_KEY" and 401.
        env['OPENAI_API_KEY'] = this.config.apiKey
      } else {
        // Populate the env var(s) pi-ai reads for this provider so auth works without
        // requiring the user to pre-configure ~/.pi/agent/auth.json.
        const envKeysByProvider: Record<string, string[]> = {
          openai: ['OPENAI_API_KEY'],
          openrouter: ['OPENROUTER_API_KEY'],
          anthropic: ['ANTHROPIC_API_KEY'],
          google: ['GEMINI_API_KEY'],
          deepseek: ['DEEPSEEK_API_KEY'],
          groq: ['GROQ_API_KEY'],
          xai: ['XAI_API_KEY'],
          cerebras: ['CEREBRAS_API_KEY'],
          moonshotai: ['MOONSHOT_API_KEY'],
          'moonshotai-cn': ['MOONSHOT_API_KEY'],
          minimax: ['MINIMAX_API_KEY'],
          'minimax-cn': ['MINIMAX_API_KEY'],
          mistral: ['MISTRAL_API_KEY'],
          'vercel-ai-gateway': ['AI_GATEWAY_API_KEY'],
          fireworks: ['FIREWORKS_API_KEY'],
          zai: ['ZAI_API_KEY'],
        }
        const keys = (provider && envKeysByProvider[provider]) || ['ANTHROPIC_API_KEY']
        for (const key of keys) {
          env[key] = this.config.apiKey
        }
      }
    }

    // If a custom baseUrl is provided, write it to ~/.pi/agent/models.json
    // so Pi CLI's model registry picks up the custom endpoint.
    // Pi CLI does not read OPENAI_BASE_URL — the baseUrl is baked into the
    // built-in model registry. The only way to override it is via models.json.
    if (this.config.baseUrl && provider) {
      this.writeModelsJsonOverride(provider, this.config.baseUrl)
    }

    return env
  }

  /**
   * Name of the compatibility provider we create in models.json when the user
   * configures a custom baseUrl with the `openai` provider. The built-in
   * `openai` provider defaults to the OpenAI Responses API (`/v1/responses`),
   * but most third-party OpenAI-compatible endpoints only support the Chat
   * Completions API (`/v1/chat/completions`). The compat provider uses
   * `api: "openai-completions"` to route requests correctly.
   */
  private static readonly COMPAT_PROVIDER_NAME = 'openai-compat'

  /**
   * Determine if we should use a compatibility provider instead of the built-in
   * `openai` provider. Returns true when:
   *   - The effective provider is `openai`
   *   - A custom baseUrl is configured
   *   - The baseUrl is NOT the real OpenAI endpoint (api.openai.com)
   *
   * When detectProviderFromBaseUrl() recognizes the baseUrl (e.g. deepseek,
   * openrouter), resolveEffectiveProvider() returns that provider instead of
   * `openai`, so this method returns false — those providers already use
   * `openai-completions` API.
   */
  private shouldUseCompatProvider(): boolean {
    const provider = this.resolveEffectiveProvider()
    if (provider !== 'openai') return false
    if (!this.config.baseUrl) return false
    const lower = this.config.baseUrl.toLowerCase()
    if (lower.includes('api.openai.com')) return false
    return true
  }

  /** 用户没给某个模型配窗口时，沿用 pi 自己在 models.json 里用的默认值。 */
  private static readonly DEFAULT_CONTEXT_WINDOW = 128000

  /** 端点与目录都拿不到输出上限、用户也没配时的保守默认值（对齐 soc-verify：32K）。 */
  private static readonly DEFAULT_MAX_OUTPUT_TOKENS = 32768

  /**
   * 用户在模型设置里为该模型配的上下文窗口（token 数）。
   *
   * `modelContextWindows` 以实际模型名（如 kimi-k3）为键，chatSession 会按别名再补一份
   * 同值键；pi 的 config.model 是真名，所以先按注册用的 modelId（去掉 provider 前缀）查，
   * 再按原始 config.model 查，都查不到才退回 pi 的默认。
   */
  private resolveContextWindow(modelId: string): number {
    const windows = this.config.modelContextWindows
    if (!windows) return PiSessionProcess.DEFAULT_CONTEXT_WINDOW
    for (const key of [modelId, this.config.model]) {
      const value = key ? windows[key] : undefined
      if (typeof value === 'number' && value > 0) return value
    }
    return PiSessionProcess.DEFAULT_CONTEXT_WINDOW
  }

  /**
   * 用户在模型设置里为该模型配的最大输出 token，或端点探测缓存里的值。
   *
   * 键的形态与 resolveContextWindow 一致（真名 + 别名双份）；两级来源的优先级已在
   * 下发侧合并好（用户覆盖 > 端点探测），这里只管取值，缺省回退 32K 保守默认。
   */
  private resolveMaxOutputTokens(modelId: string): number {
    const limits = this.config.modelMaxOutputTokens
    if (!limits) return PiSessionProcess.DEFAULT_MAX_OUTPUT_TOKENS
    for (const key of [modelId, this.config.model]) {
      const value = key ? limits[key] : undefined
      if (typeof value === 'number' && value > 0) return value
    }
    return PiSessionProcess.DEFAULT_MAX_OUTPUT_TOKENS
  }

  /** 去掉 `<provider>/` 前缀：models.json 里的条目 id 不带 provider，spawn 参数也不带。 */
  private stripProviderPrefix(model: string): string {
    const compatPrefix = `${PiSessionProcess.COMPAT_PROVIDER_NAME}/`
    if (model.toLowerCase().startsWith(compatPrefix.toLowerCase())) return model.slice(compatPrefix.length)
    return model.replace(/^openai\//i, '')
  }

  /**
   * compat provider 要登记的模型 id：当前模型 + 界面能给用户选的那些（配置里的
   * haiku/sonnet/opus 槽位，由 chatSession 随会话配置带下来）。
   *
   * 为什么必须一次登记全：pi 的 `set_model` 只在启动时读到的可用快照里找模型
   * （`rpc-mode.js` 找不到就回 `Model not found`），而 models.json 没有重读命令。
   * 只登记当前那一个，等于让「输入框换模型」在这条引擎上永远只能靠重启。
   */
  private compatRegistrableModelIds(): string[] {
    const ids = [this.config.model, ...(this.config.selectableModels ?? [])]
      .filter((m): m is string => typeof m === 'string' && m.trim() !== '')
      .map((m) => this.stripProviderPrefix(m))
    return [...new Set(ids)]
  }

  /**
   * Write a models.json override so Pi CLI can use custom OpenAI-compatible
   * endpoints.
   *
   * When the effective provider is `openai` with a custom (non-OpenAI) baseUrl,
   * we create a separate `openai-compat` provider entry that uses the
   * `openai-completions` API (`/v1/chat/completions`) instead of the default
   * `openai-responses` API (`/v1/responses`). Most third-party endpoints only
   * support Chat Completions.
   *
   * For other providers, we simply set the baseUrl override.
   */
  private writeModelsJsonOverride(provider: string, baseUrl: string): void {
    try {
      const configDir = path.join(os.homedir(), '.pi', 'agent')
      const modelsJsonPath = path.join(configDir, 'models.json')

      // Read existing models.json if present
      let existing: PiModelsJson = { providers: {} }
      if (fs.existsSync(modelsJsonPath)) {
        try {
          existing = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf-8'))
          if (!existing.providers) existing.providers = {}
        } catch {
          existing = { providers: {} }
        }
      }

      if (this.shouldUseCompatProvider()) {
        // Create a custom provider that uses openai-completions API
        // instead of the default openai-responses API
        const compatName = PiSessionProcess.COMPAT_PROVIDER_NAME
        if (!existing.providers[compatName]) {
          existing.providers[compatName] = {}
        }
        const cp = existing.providers[compatName]
        cp.name = 'OpenAI Compatible'
        cp.api = 'openai-completions'
        cp.baseUrl = baseUrl
        cp.apiKey = '$OPENAI_API_KEY'
        cp.compat = {
          supportsStore: false,
          supportsDeveloperRole: false,
          maxTokensField: 'max_tokens',
          supportsStrictMode: false,
        }

        // Register the current model plus every model the UI can offer for this
        // provider. pi's `set_model` only accepts ids already in its available
        // snapshot, and models.json is read once at spawn with no refresh command,
        // so a model that is not registered here cannot be switched to live.
        for (const modelId of this.compatRegistrableModelIds()) {
          if (!cp.models) cp.models = []
          // Remove existing entry for this model to avoid duplicates
          cp.models = cp.models.filter((m) => m.id !== modelId)
          cp.models.push({
            id: modelId,
            name: modelId,
            ...PI_COMPAT_REASONING_CAPABILITY,
            input: ['text', 'image'],
            contextWindow: this.resolveContextWindow(modelId),
            maxTokens: this.resolveMaxOutputTokens(modelId),
          })
        }

        info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Wrote models.json compat provider | provider=${compatName} | api=openai-completions | baseUrl=${baseUrl} | models=${this.compatRegistrableModelIds().join(',') || '(none)'}`)
      } else {
        // Original behavior: just set baseUrl for the provider
        if (!existing.providers[provider]) {
          existing.providers[provider] = {}
        }
        existing.providers[provider].baseUrl = baseUrl
        info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Wrote models.json override | provider=${provider} | baseUrl=${baseUrl}`)
      }

      // Ensure directory exists
      if (!fs.existsSync(configDir)) {
        fs.mkdirSync(configDir, { recursive: true })
      }

      fs.writeFileSync(modelsJsonPath, JSON.stringify(existing, null, 2), 'utf-8')
    } catch (err) {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Failed to write models.json override`, err)
    }
  }

  /**
   * 把引擎级重试预算投影到 pi 的用户级 settings.json（429/5xx 的内部退避全靠它）。
   *
   * 合并策略见 `mergeRetrySettings`：只升不降、尊重用户显式关闭。失败不阻塞启动 ——
   * 没有这份投影 pi 也会按它自己的默认（3 次）重试，只是限速场景更容易露出失败卡片。
   */
  private projectRetrySettings(): void {
    try {
      const configDir = path.join(os.homedir(), '.pi', 'agent')
      const settingsPath = path.join(configDir, 'settings.json')

      let existing: unknown = {}
      if (fs.existsSync(settingsPath)) {
        try {
          existing = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))
        } catch {
          existing = {}
        }
      }

      const merged = mergeRetrySettings(existing)
      const retry = merged.retry as { maxRetries?: number; baseDelayMs?: number; enabled?: boolean }

      if (!fs.existsSync(configDir)) {
        fs.mkdirSync(configDir, { recursive: true })
      }
      fs.writeFileSync(settingsPath, JSON.stringify(merged, null, 2), 'utf-8')
      info(
        'PiSessionProcess',
        `[${this.sessionId.slice(0, 8)}] Wrote settings.json retry override | enabled=${retry.enabled} | maxRetries=${retry.maxRetries} | baseDelayMs=${retry.baseDelayMs}`,
      )
    } catch (err) {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Failed to write settings.json retry override`, err)
    }
  }

  /**
   * 把 MCP 面板的配置投影到 pi 读得到的用户级 mcp.json (#53)。
   *
   * 失败不阻塞会话启动 —— 没有 MCP 的会话照样能用 —— 但日志要能说清
   * 「面板上启用了、对话里调不到」是哪一步断的。
   */
  private projectMcpConfig(): void {
    try {
      // 待办与生图 MCP 都是应用内服务器，只投影给这一次 spawn：URL 带本会话 id 与工作区，
      // Agent 建的待办才能反查到会话、归到正确的项目，生图才能找到该问谁授权、图落在哪。
      const extras: Record<string, LoopbackMcpEntry> = {}
      const todoEntry = getTodoMcpEntry(this.sessionId, this.config.cwd)
      if (todoEntry) extras[TODO_MCP_SERVER_KEY] = todoEntry
      const imageGenEntry = getImageGenMcpEntry(this.sessionId, this.config.cwd)
      if (imageGenEntry) extras[IMAGEGEN_MCP_SERVER_KEY] = imageGenEntry
      // 内嵌浏览器（#171）：持久的 WebContentsView tab + 接管与 secret 通道
      const browserEntry = getBrowserMcpEntry(this.sessionId, this.config.cwd)
      if (browserEntry) extras[BROWSER_MCP_SERVER_KEY] = browserEntry
      // 队友工具面（#160）：与 claude-code 侧同口径，只在 teammateDm 会话注入
      const teamEntry = this.config.teamAgentTeammateId
        ? getTeamAgentMcpEntry(this.sessionId, this.config.cwd, this.config.teamAgentTeammateId)
        : null
      if (teamEntry) extras[TEAM_AGENT_MCP_SERVER_KEY] = teamEntry
      const result = syncPiMcpConfigFromStore(
        undefined,
        Object.keys(extras).length > 0 ? extras : undefined,
      )
      if (result.error) {
        warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] MCP projection skipped | ${result.error}`)
        return
      }
      const enabled = result.written.filter(w => w.entry.enabled !== false).map(w => w.name)
      info(
        'PiSessionProcess',
        `[${this.sessionId.slice(0, 8)}] MCP projected | path=${result.path} | enabled=${enabled.join(',') || '(none)'} | skipped=${result.skipped.map(s => `${s.key}:${s.reason}`).join(',') || '(none)'}`,
      )
    } catch (err) {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] MCP projection threw`, err)
    }
  }

  /**
   * The provider this session's process is actually addressed by: the compat
   * provider when we registered a custom OpenAI-compatible endpoint, otherwise
   * the resolved built-in one. `--provider` and RPC `set_model` must use the
   * same value — pi looks models up by `provider/id` in its snapshot.
   */
  private spawnProviderName(): string | undefined {
    return this.shouldUseCompatProvider()
      ? PiSessionProcess.COMPAT_PROVIDER_NAME
      : this.resolveEffectiveProvider()
  }

  private buildArgs(): string[] {
    const args: string[] = []

    // When using the compat provider (openai-compat), pass that as --provider
    // so Pi CLI resolves the model from our custom models.json entry.
    const provider = this.spawnProviderName()

    if (provider) {
      args.push('--provider', provider)
    }

    if (this.config.model) {
      // Strip a leading "<provider>/" if the user/UI already embedded it to match
      // the provider we resolved. pi's resolver tolerates this, but stripping it
      // makes the fallback model builder kick in cleanly for unknown custom ids.
      let model = this.config.model
      if (provider) {
        const prefix = `${provider}/`.toLowerCase()
        if (model.toLowerCase().startsWith(prefix)) {
          model = model.slice(prefix.length)
        }
      }
      args.push('--model', model)
    }
    if (this.config.apiKey) args.push('--api-key', this.config.apiKey)
    // 关着就什么都不传（pi 自己按 off 走），保持既有参数形态不变；开着才把档位带上 ——
    // 此前这里写死 medium，用户选的深度根本没进 pi。
    if (this.config.thinkingEnabled === true) {
      args.push('--thinking', toPiThinkingLevel(true, this.config.effortLevel ?? 'medium'))
    }
    // 带上 pi 自己的会话文件，否则新进程起来就是一个没有历史的新会话
    if (this._piSessionFile) args.push('--session', this._piSessionFile)
    if (this.config.systemPrompt) args.push('--system-prompt', this.config.systemPrompt)
    // 待办提示与调用方的追加提示合成同一个 flag：pi 只认最后一个
    // --append-system-prompt，分成两个会把用户的提示词顶掉。
    const todoHint =
      !this.config.disableMcp && getTodoMcpEntry(this.sessionId, this.config.cwd) ? TODO_AVAILABILITY_HINT : ''
    const embeddedBrowserHint =
      !this.config.disableMcp && getBrowserMcpEntry(this.sessionId, this.config.cwd) ? BROWSER_AVAILABILITY_HINT : ''
    const teamHint =
      !this.config.disableMcp && this.config.teamAgentTeammateId
        ? getTeamAgentMcpEntry(this.sessionId, this.config.cwd, this.config.teamAgentTeammateId)
          ? TEAM_AGENT_AVAILABILITY_HINT
          : ''
        : ''
    const memoryPrompt = getTeammateMemoryPrompt(this.config.teamAgentTeammateId)
    const appendPrompt = [this.config.appendSystemPrompt, todoHint, embeddedBrowserHint, teamHint, memoryPrompt]
      .filter(Boolean)
      .join('\n\n')
    if (appendPrompt) args.push('--append-system-prompt', appendPrompt)

    // plan 的只读语义全靠这个扩展（来路与口径见 piPlanModeExtension）：起进程时不带它，
    // 就等于「界面显示计划模式、工具照写不误」 (#45)。
    this.planModeExtensionLoaded = false
    if (this.config.permissionMode === 'plan') {
      const extensionPath = resolvePlanModeExtensionPath()
      if (extensionPath) {
        args.push('--extension', extensionPath)
        // 旧会话的 transcript 里没有 plan 的两个 helper；不补回去，pi 恢复工具集后
        // 扩展会拒绝 /plan start，宿主只能等到一次超时 (#45)。
        // 调用方显式指定工具面时以调用方为准（避免两个 --tools 相互覆盖）。
        if (this.config.allowedTools === undefined) {
          args.push('--tools', PLAN_MODE_HELPER_TOOL_MODIFIERS)
        }
        this.planModeExtensionLoaded = true
      } else {
        warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Plan mode extension not loadable | plan cannot be enforced for this process`)
      }
    }

    this.applySelectedAgent(args)

    // #95 per-session 工具面与 MCP 投影。
    //
    // pi 的 --tools 有两种形态（docs/cli.md）：
    //  - `--tools a,b`：只保留列出的内置/扩展工具（不列 MCP 时它们也被移除）；
    //  - `--no-tools`：全部工具（内置/扩展/自定义/MCP）都关掉。
    // 所以 `allowedTools: []` 映射为 --no-tools，非空映射为逗号列表；undefined
    // 表示不裁剪，保持既有行为。
    if (this.config.allowedTools !== undefined) {
      if (this.config.allowedTools.length === 0) {
        args.push('--no-tools')
      } else {
        args.push('--tools', this.config.allowedTools.join(','))
      }
    }
    if (this.config.disableMcp) {
      args.push('--no-mcp')
    }

    return args
  }

  /**
   * 把界面所选的 agent 真的落到这条会话上 (issue #46)。
   *
   * pi 没有 `--agent` 旗子（1.3.0 的 dist/cli/args.js 里根本没有），也没有能设主线程人设的
   * RPC 命令。而 Claude 那条 `--agent` 本身就是把定义正文当成主线程的 system prompt
   * （engine/src/main.tsx:2586 `systemPrompt = agentSystemPrompt`）—— 所以这里把同一段正文
   * 交给 `--append-system-prompt` 才是同构做法：pi 自己的工具说明留在 preamble，persona 作为
   * addendum 叠上去，两边都是「本会话以此 agent 运行」。
   *
   * 传的是文件路径而不是正文：pi 的 resolvePromptInput 认在盘的路径（并把它记进
   * appendSystemPromptSourcePaths），于是长人设不会撞上 Windows 的命令行长度上限，
   * 上游请求里出现的也正是这段正文 —— 探针测试就是照这个断言的。
   *
   * 同时带上子代理扩展：它让 `.pi/agents` 里的定义在 pi 侧成为一等公民并给出委派能力
   * （来路与口径见 piSubagentsExtension）。只在选了 agent 时带，跟 #45 一样按意图加载。
   */
  private applySelectedAgent(args: string[]): void {
    this.agentApplied = this.config.agent ? false : null
    this.subagentsExtensionLoaded = false
    const agent = this.config.agent
    if (!agent) return

    const extensionPath = resolveSubagentsExtensionPath()
    if (extensionPath) {
      args.push('--extension', extensionPath)
      this.subagentsExtensionLoaded = true
    } else {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Subagents extension not loadable | ${agent} cannot delegate for this process`)
    }

    const definition = findAgentDefinition(agent, { kinds: ['claude', 'pi'], cwd: this.config.cwd })
    if (!definition) {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Selected agent has no definition on disk | agent=${agent}`)
      return
    }
    if (!definition.body) {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Selected agent definition is empty | agent=${agent}`)
      return
    }

    // 每次 spawn 独立命名：旧进程只回收自己那份，不会误删新进程的文件
    let promptPath: string
    try {
      promptPath = writeSessionTempFile(this.sessionId, 'pi-agent', definition.body)
      this.tempArtifacts.push(promptPath)
    } catch (err) {
      warn('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Failed to write agent persona file | agent=${agent}`, err)
      return
    }

    args.push('--append-system-prompt', promptPath)
    this.agentApplied = true
    info('PiSessionProcess', `[${this.sessionId.slice(0, 8)}] Agent persona attached | agent=${agent} | source=${definition.source} | bodyLen=${definition.body.length} | file=${promptPath}`)
  }
}
