import { channel } from 'node:diagnostics_channel'
import { taskDiagnosticSchema, type TaskDiagnostic } from '../../../shared/contracts/task-diagnostics'

type Failure = NonNullable<TaskDiagnostic['socketFailure']>
const descriptions: Record<Failure, string> = {
  dns: '域名解析失败', tcp: '网络连接失败', tls: 'TLS 握手失败', timeout: '连接超时',
  http: '服务器未接受升级', upgrade: '协议升级校验失败', transport: '连接中断', unknown: '底层原因未知'
}

function errorCode(error: unknown, depth = 0): TaskDiagnostic['networkCode'] {
  if (!error || typeof error !== 'object' || depth > 3) return
  if ('code' in error) {
    const code = taskDiagnosticSchema.shape.networkCode.safeParse(error.code)
    if (code.success && code.data) return code.data
  }
  if (error instanceof AggregateError) {
    for (const entry of error.errors.slice(0, 8)) {
      const code = errorCode(entry, depth + 1)
      if (code) return code
    }
  }
  if ('cause' in error) return errorCode(error.cause, depth + 1)
}

// 原生 WebSocket 的 error 通常只有通用文案。旁听本次握手，绝不重放带签名的请求。
export function observeHandshake(url: URL) {
  const headers = channel('undici:request:headers')
  const errors = channel('undici:request:error')
  const startedAt = Date.now()
  let handshakeMs: number | undefined
  let httpStatus: number | undefined
  let networkCode: TaskDiagnostic['networkCode']

  function observe(message: unknown) {
    if (!message || typeof message !== 'object' || !('request' in message)) return
    const request = message.request
    if (!request || typeof request !== 'object' || !('origin' in request) || !('path' in request)) return
    if (request.path !== url.pathname + url.search || !('upgrade' in request) || request.upgrade !== 'websocket') return
    const origin = request.origin instanceof URL ? request.origin.origin : request.origin
    if (origin !== 'https://' + url.host && origin !== url.origin) return
    if ('response' in message) {
      const response = message.response
      if (response && typeof response === 'object' && 'statusCode' in response) {
        const status = taskDiagnosticSchema.shape.httpStatus.safeParse(response.statusCode)
        if (status.success) httpStatus = status.data
      }
    }
    if ('error' in message) networkCode ??= errorCode(message.error)
  }
  headers.subscribe(observe)
  errors.subscribe(observe)
  function finish() {
    if (handshakeMs === undefined) {
      handshakeMs = Math.max(0, Date.now() - startedAt)
      headers.unsubscribe(observe)
      errors.unsubscribe(observe)
    }
    return { handshakeMs, httpStatus, networkCode }
  }

  function failure(opened: boolean, timedOut: boolean, error?: unknown) {
    networkCode ??= errorCode(error)
    let socketFailure: Failure = 'unknown'
    if (timedOut || networkCode?.includes('TIMEOUT') || networkCode === 'ETIMEDOUT') socketFailure = 'timeout'
    else if (opened) socketFailure = 'transport'
    else if (httpStatus !== undefined) socketFailure = httpStatus === 101 ? 'upgrade' : 'http'
    else if (networkCode === 'ENOTFOUND' || networkCode === 'EAI_AGAIN') socketFailure = 'dns'
    else if (networkCode && /CERT|TLS|SSL|SIGNATURE|EPROTO/.test(networkCode)) socketFailure = 'tls'
    else if (networkCode) socketFailure = 'tcp'
    const detail = !opened && httpStatus ? 'HTTP ' + httpStatus : networkCode
    return { fields: { ...finish(), socketFailure }, description: descriptions[socketFailure] + (detail ? ' · ' + detail : '') }
  }
  return { finish, failure }
}
