/**
 * 本地脚本 API 的稳定错误（#168）。
 *
 * 与团队域错误同一精神：HTTP 层只按 code 映射状态码，不把引擎异常原文
 * 当成用户可见的语义。OpenBot 在 token 之前先按 Origin/Host 拒绝，错误码
 * 401 / 403 / 404 / 413 / 415 / 429 / 503 的边界在 server.ts 落地。
 */
import type { AutomationErrorCode } from '@/shared/automation'

const STATUS_BY_CODE: Record<AutomationErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  invalid_request: 400,
  unsupported_media_type: 415,
  payload_too_large: 413,
  quota_exceeded: 429,
  owner_only: 403,
  unavailable: 503,
}

export class AutomationError extends Error {
  constructor(
    readonly code: AutomationErrorCode,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'AutomationError'
  }
}

export function isAutomationError(err: unknown): err is AutomationError {
  return err instanceof AutomationError
}

export function automationHttpStatus(code: AutomationErrorCode): number {
  return STATUS_BY_CODE[code] ?? 500
}

/** 任意异常压成 HTTP 体的 code/message；未知异常一律 unavailable，不透堆栈。 */
export function toAutomationErrorBody(err: unknown): {
  status: number
  body: { error: { code: AutomationErrorCode; message: string } }
} {
  if (isAutomationError(err)) {
    return {
      status: automationHttpStatus(err.code),
      body: { error: { code: err.code, message: err.message } },
    }
  }
  return {
    status: 503,
    body: { error: { code: 'unavailable', message: 'automation request failed' } },
  }
}
