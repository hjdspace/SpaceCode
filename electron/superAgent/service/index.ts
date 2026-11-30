/**
 * Super Agent 服务层 —— 公共入口。
 *
 * 实现拆到同级模块：types（类型/选项）、runtime（项目运行时与 Effect 接线）、
 * replies（结果文案）、commands/*（公共命令表面）。本文件只做装配与 re-export，
 * 保持 `./service` 的对外导入面不变。
 */
import { createServiceRuntime } from './runtime'
import { createRouterCommands } from './commands/router'
import { createWorkerCommands } from './commands/worker'
import { createSystemCommands } from './commands/system'
import type { SuperAgentService, SuperAgentServiceOptions } from './types'

export type {
  SuperAgentService,
  SuperAgentServiceOptions,
  SuperAgentWorkerDeliveryRequest,
  SuperAgentWorkerDeliveryOutcome,
  SuperAgentWorkerDeliverer,
  SuperAgentWorkerReportResult,
  SuperAgentShutdownResult,
} from './types'
export {
  renderSuperAgentDesktopResultReply,
  renderSuperAgentResultReply,
} from './replies'

export function createSuperAgentService(options: SuperAgentServiceOptions = {}): SuperAgentService {
  const rt = createServiceRuntime(options)
  return {
    ...createRouterCommands(rt),
    ...createWorkerCommands(rt),
    ...createSystemCommands(rt),
  }
}
