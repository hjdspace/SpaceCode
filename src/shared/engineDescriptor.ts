/**
 * 引擎能力描述符 —— 「能力位而不是 if 分支」的单一真相源。
 *
 * 之前 chatSession / sessionProcess / teamDm / turnEnd 各自写
 * `engine === 'pi' ? ... : ...`。同一个引擎事实散在多处，新增第三个引擎时
 * 只能靠 grep 找分支，漏一处就是行为不一致。这里把两个引擎**真实**的差异
 * 收成一份只读描述符，调用方按能力位分支。
 *
 * 只描述事实，不描述期望：字段值与现有实现逐条对应（见各字段注释）。
 * 没有依据的差异不写进来 —— 一个从不成立的布尔位只会让调用方多一条死分支。
 */

export type EngineDescriptorType = 'claude-code' | 'pi'

/** 引擎原生工具名 → 渲染层（Claude Code PascalCase 口径）规范名。 */
export type EngineToolAliases = Readonly<Record<string, string>>

export interface EngineToolVocabulary {
  /**
   * 引擎原生名 → 渲染层规范名。空对象表示引擎本来就用规范名。
   * 实时事件映射与历史恢复必须共用这一张表，否则同一份转录在实时和重开会
   * 长成两种工具卡片。
   */
  aliases: EngineToolAliases
}

export interface EngineDescriptor {
  type: EngineDescriptorType
  /**
   * 宿主可以在工具边界中止当前回合，把排队的插话消息接到下一轮。
   * 两个引擎都走这条宿主侧协议（turn store 的 steerPendingMessage），
   * 不是引擎原生能力，所以描述符里标记为双方共有。
   */
  steer: boolean
  /**
   * 运行中收到新 prompt 时不会丢消息：claude-code 的 CLI 串行消费 stdin 队列，
   * pi 用 `streamingBehavior: 'followUp'` 排到当前 run 之后。
   */
  concurrentTurns: boolean
  /** 引擎是否在事件 / result 帧里上报 token usage。 */
  reportsUsage: boolean
  /**
   * 压缩由谁发起：'host' = 宿主判断阈值并发送 `/compact`（见 contextUsageService），
   * 引擎只负责执行；'engine' = 引擎自己决定压缩时机。
   */
  compaction: 'engine' | 'host'
  /**
   * 引擎内部自带上游重试。pi 对上流 429/5xx/网络错误按 piRetrySettings 退避重试，
   * 耗尽后以 `stop_reason: 'error'` 收场 —— 此时再 abort+重发只会重复撞限速。
   */
  internalRetries: boolean
  /**
   * 模型 id 是否由引擎自己解析。pi 把 `--model` 直接交给上游；claude-code
   * 只按 haiku/sonnet/opus 三个槽位路由，真实模型名必须反查成别名。
   */
  resolvesModelAlias: boolean
  /** 是否消费 spawn 期下发的 `--disallowedTools`（技能白名单）。 */
  supportsDisallowedTools: boolean
  /** 是否有「内置 / 安装版」两种引擎来源（决定是否展示 engineSource 设置）。 */
  hasEngineSource: boolean
  /** 是否支持预热拉起（只为 claude-code 的 spawn→init 冷启动优化）。 */
  supportsWarmup: boolean
  /** 队友欢迎提示词方言：是否要求先调用 AskUserQuestion。 */
  welcomeDialect: 'claude' | 'pi'
  tools: EngineToolVocabulary
}

const CLAUDE_CODE_DESCRIPTOR: EngineDescriptor = {
  type: 'claude-code',
  steer: true,
  concurrentTurns: true,
  reportsUsage: true,
  compaction: 'host',
  internalRetries: false,
  resolvesModelAlias: false,
  supportsDisallowedTools: true,
  hasEngineSource: true,
  supportsWarmup: true,
  welcomeDialect: 'claude',
  tools: {
    aliases: {},
  },
}

const PI_DESCRIPTOR: EngineDescriptor = {
  type: 'pi',
  steer: true,
  concurrentTurns: true,
  reportsUsage: true,
  compaction: 'host',
  internalRetries: true,
  resolvesModelAlias: true,
  supportsDisallowedTools: false,
  hasEngineSource: false,
  supportsWarmup: false,
  welcomeDialect: 'pi',
  tools: {
    aliases: {
      bash: 'Bash',
      read: 'Read',
      write: 'Write',
      edit: 'Edit',
      grep: 'Grep',
      find: 'Glob',
    },
  },
}

export const ENGINE_DESCRIPTORS: Readonly<Record<EngineDescriptorType, EngineDescriptor>> = {
  'claude-code': CLAUDE_CODE_DESCRIPTOR,
  pi: PI_DESCRIPTOR,
}

/**
 * 取描述符。缺省与未知引擎一律按 claude-code —— 与 engineGateway 的默认引擎、
 * EngineSessionConfig 的 `engineType` 缺省口径一致（少一个引擎位只会让老会话
 * 按默认引擎跑，而不是拿不到描述符）。
 */
export function getEngineDescriptor(type?: string | null): EngineDescriptor {
  if (type === 'pi') return PI_DESCRIPTOR
  return CLAUDE_CODE_DESCRIPTOR
}
