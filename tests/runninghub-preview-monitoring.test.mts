import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { RunningHubPreviewSession } from '../src/main/providers/runninghub/preview-session.ts'
import { previewSnapshotSchema, type PreviewSnapshot } from '../src/shared/contracts/preview.ts'
import { taskDiagnosticSchema, type TaskDiagnostic } from '../src/shared/contracts/task-diagnostics.ts'
import type { PreviewSessionOptions } from '../src/main/modules/jobs/ports/preview-session.ts'

class TestSocket extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 3
  static instances: TestSocket[] = []
  readyState = 0
  constructor(_url: string) { super(); TestSocket.instances.push(this) }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
  close() {
    this.readyState = 3
    this.dispatchEvent(Object.assign(new Event('close'), { code: 1000, reason: '', wasClean: true }))
  }
  message(type: string, data: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, data }) }))
  }
  sample(step: number) {
    this.message('kj_preview_override', { node_id: 'preview', step, total: 6,
      image: Buffer.from([255, 216, step, 255, 217]).toString('base64'), mime: 'image/jpeg' })
  }
}

const definition = JSON.stringify({ samplingNodes: ['preview'], videoOutputs: [{ nodeId: 'high', kind: 'final', prefix: 'Final' }],
  capabilities: { status: 'ready', sampling: true, draft: false, final: true, unclassifiedOutputs: 0 } })

function initial(): PreviewSnapshot {
  return { id: randomUUID(), taskId: '1234567890123456789', workflowId: '123456789012', workflowConfigId: randomUUID(),
    accountId: randomUUID(), projectId: randomUUID(), draftId: randomUUID(), connection: 'connecting', remoteStatus: 'running',
    capabilities: { status: 'checking', sampling: null, draft: null, final: null, unclassifiedOutputs: 0 },
    stage: '', step: 0, total: 0, samplingStep: 0, samplingTotal: 0, sampling: null, draft: null, final: null, notice: '', cancelState: 'none' }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

function fixture(context: TestContext, confirmStall?: PreviewSessionOptions['confirmStall']) {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.parse('2026-12-28T00:00:00Z') })
  const originalFetch = globalThis.fetch
  const originalSocket = globalThis.WebSocket
  TestSocket.instances = []
  // 所有远端访问都由替身接管，未列出的路由直接拒绝，绝不调用真实接口。
  globalThis.WebSocket = TestSocket as unknown as typeof WebSocket
  const requests: string[] = []
  const logs: TaskDiagnostic[] = []
  const response = { status: 'RUNNING', results: [] as { nodeId: string; url: string; outputType: string }[], cancelCode: 0, hang: false }
  const state = initial()
  globalThis.fetch = async (url, input) => {
    const path = new URL(String(url)).pathname
    requests.push(path)
    if (path.endsWith('/query')) {
      if (response.hang) return new Promise<Response>((_resolve, reject) => {
        input?.signal?.addEventListener('abort', () => reject(new Error('mock aborted')), { once: true })
      })
      return new Response(JSON.stringify({ taskId: state.taskId, status: response.status, results: response.results }))
    }
    if (path.endsWith('/outputs')) return new Response(JSON.stringify({ code: 0, data: { netWssUrl: 'wss://www.runninghub.cn/ws?token=SECRET' } }))
    if (path.endsWith('/cancel')) return new Response(JSON.stringify({ code: response.cancelCode }))
    throw new Error('禁止未预期的远端调用')
  }
  const session = new RunningHubPreviewSession({ initial: state, credential: 'SECRET', workflowDefinition: definition,
    emit: () => undefined, diagnose: (entry) => logs.push(entry), confirmStall })
  context.after(async () => {
    session.stop()
    await flush()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalSocket
    context.mock.timers.reset()
  })
  return { session, requests, logs, response,
    async start() {
      session.start()
      await flush()
      const socket = TestSocket.instances.at(-1)
      assert.ok(socket)
      socket.open()
      return socket
    } }
}

test('首张 0 步噪点图之后 60 秒停更，普通进度不解除提示，3 分钟才询问', async (context) => {
  let prompts = 0
  const f = fixture(context, async () => { prompts += 1; return false })
  const socket = await f.start()
  socket.sample(0)
  context.mock.timers.tick(60000)
  socket.message('progress', { value: 2, max: 12 })
  assert.match(f.session.snapshot().stage, /长时间未更新/)
  assert.match(f.session.snapshot().notice, /60 秒/)
  assert.equal(f.session.snapshot().previewMonitoring?.mode, 'polling')
  assert.equal(prompts, 0)
  await flush()
  context.mock.timers.tick(120000)
  await flush()
  assert.equal(prompts, 1)
  assert.equal(f.session.snapshot().cancelState, 'none')
  assert.ok(f.requests.filter((path) => path.endsWith('/query')).length > 1)
  assert.ok(f.requests.every((path) => !path.endsWith('/cancel') && !path.endsWith('/create')))
  assert.equal(previewSnapshotSchema.safeParse(f.session.snapshot()).success, true)
  context.mock.timers.tick(180000)
  await flush()
  assert.equal(prompts, 2)
})

test('用户确认后只取消原任务，平台拒绝不伪造取消成功', async (context) => {
  const f = fixture(context, async () => true)
  f.response.cancelCode = 1
  await f.start()
  context.mock.timers.tick(180000)
  await flush()
  assert.equal(f.requests.filter((path) => path.endsWith('/cancel')).length, 1)
  assert.equal(f.session.snapshot().cancelState, 'rejected')
  assert.equal(f.session.snapshot().remoteStatus, 'running')
  assert.ok(f.logs.some((entry) => entry.endpoint === 'cancel' && entry.platformCode === 1))
})

test('用户确认且平台接受中止后停止提醒，保留远端状态和取消回执', async (context) => {
  let prompts = 0
  const f = fixture(context, async () => { prompts += 1; return true })
  await f.start()
  context.mock.timers.tick(180000)
  await flush()
  assert.equal(f.session.snapshot().cancelState, 'requested')
  assert.equal(f.session.snapshot().remoteStatus, 'running')
  assert.equal(f.session.snapshot().previewMonitoring, null)
  context.mock.timers.tick(360000)
  await flush()
  assert.equal(prompts, 1)
  assert.equal(f.requests.filter((path) => path.endsWith('/cancel')).length, 1)
})

test('新采样使旧弹窗决定失效，即使晚返回中止也不取消任务', async (context) => {
  let signal: AbortSignal | undefined
  let choose: ((cancel: boolean) => void) | undefined
  const f = fixture(context, (_snapshot, pending) => {
    signal = pending
    return new Promise<boolean>((resolve) => { choose = resolve })
  })
  const socket = await f.start()
  socket.sample(0)
  context.mock.timers.tick(180000)
  assert.equal(f.session.snapshot().previewMonitoring?.awaitingDecision, true)
  socket.sample(1)
  assert.equal(signal?.aborted, true)
  choose?.(true)
  await flush()
  assert.equal(f.session.snapshot().previewMonitoring?.staleSince, undefined)
  assert.equal(f.session.snapshot().samplingStep, 1)
  assert.equal(f.requests.some((path) => path.endsWith('/cancel')), false)
})

test('连接断开后轮询取得运行中成片，解除停更并撤销询问', async (context) => {
  let signal: AbortSignal | undefined
  const f = fixture(context, (_snapshot, pending) => {
    signal = pending
    return new Promise<boolean>((resolve) => pending.addEventListener('abort', () => resolve(false), { once: true }))
  })
  const socket = await f.start()
  context.mock.timers.tick(180000)
  await flush()
  socket.close()
  f.response.results = [{ nodeId: 'high', url: 'https://rh-images.xiaoyaoyou.com/final.mp4', outputType: 'mp4' }]
  context.mock.timers.tick(5000)
  await flush()
  assert.equal(f.session.snapshot().final?.source, f.response.results[0]!.url)
  assert.equal(f.session.snapshot().remoteStatus, 'running')
  assert.equal(signal?.aborted, true)
  assert.equal(f.session.snapshot().previewMonitoring?.staleSince, undefined)
  assert.equal(f.requests.some((path) => path.endsWith('/cancel')), false)
})

test('查询悬挂也不阻塞 60 秒提示和 3 分钟询问，退出撤销等待', async (context) => {
  let signal: AbortSignal | undefined
  const f = fixture(context, (_snapshot, pending) => {
    signal = pending
    return new Promise<boolean>((resolve) => pending.addEventListener('abort', () => resolve(false), { once: true }))
  })
  f.response.hang = true
  f.session.start()
  context.mock.timers.tick(60000)
  assert.match(f.session.snapshot().notice, /60 秒/)
  context.mock.timers.tick(120000)
  assert.equal(f.session.snapshot().previewMonitoring?.awaitingDecision, true)
  f.session.stop()
  assert.equal(signal?.aborted, true)
  await flush()
  assert.equal(f.requests.some((path) => path.endsWith('/cancel')), false)
})

test('弹窗期间平台返回终态会撤销询问，不再取消已经完成的任务', async (context) => {
  let signal: AbortSignal | undefined
  const f = fixture(context, (_snapshot, pending) => {
    signal = pending
    return new Promise<boolean>((resolve) => pending.addEventListener('abort', () => resolve(true), { once: true }))
  })
  await f.start()
  context.mock.timers.tick(180000)
  await flush()
  f.response.status = 'SUCCESS'
  f.response.results = [{ nodeId: 'high', url: 'https://rh-images.xiaoyaoyou.com/final.mp4', outputType: 'mp4' }]
  context.mock.timers.tick(5000)
  await flush()
  assert.equal(signal?.aborted, true)
  assert.equal(f.session.snapshot().remoteStatus, 'success')
  assert.equal(f.requests.some((path) => path.endsWith('/cancel')), false)
})

test('正常排队不误报停更，转为运行后重新开始观察窗口', async (context) => {
  let prompts = 0
  const f = fixture(context, async () => { prompts += 1; return false })
  f.response.status = 'QUEUED'
  await f.start()
  for (let index = 0; index < 40; index += 1) { context.mock.timers.tick(5000); await flush() }
  assert.equal(prompts, 0)
  assert.equal(f.session.snapshot().previewMonitoring?.staleSince, undefined)
  f.response.status = 'RUNNING'
  context.mock.timers.tick(5000)
  await flush()
  context.mock.timers.tick(55000)
  assert.equal(f.session.snapshot().previewMonitoring?.staleSince, undefined)
  context.mock.timers.tick(5000)
  assert.ok(f.session.snapshot().previewMonitoring?.staleSince)
})

test('日志区分畸形、未知、二进制、节点不符和关闭原因，保留元数据且不输出原文', async (context) => {
  const f = fixture(context)
  const socket = await f.start()
  socket.sample(2)
  socket.message('SECRET-custom-event', { text: 'SECRET' })
  socket.message('kj_preview_override', { node_id: 'wrong', step: 1, total: 6 })
  socket.message('kj_preview_override', { node_id: 'preview', step: 1, total: 6 })
  socket.dispatchEvent(new MessageEvent('message', { data: 'SECRET invalid JSON' }))
  socket.dispatchEvent(new MessageEvent('message', { data: new ArrayBuffer(16) }))
  socket.readyState = 3
  socket.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: 'SECRET-close-reason', wasClean: false }))
  assert.ok(f.logs.some((entry) => entry.reason === 'unknown-event' && entry.eventTypeHash))
  assert.ok(f.logs.some((entry) => entry.reason === 'node-mismatch'))
  assert.ok(f.logs.some((entry) => entry.reason === 'missing-image'))
  assert.ok(f.logs.some((entry) => entry.reason === 'json'))
  assert.ok(f.logs.some((entry) => entry.sourceEvent === 'binary' && entry.payloadLength === 16))
  assert.ok(f.logs.some((entry) => entry.step === 2 && entry.total === 6 && entry.mime === 'image/jpeg'))
  assert.ok(f.logs.some((entry) => entry.closeCode === 1006 && entry.closeReason === 'provided-redacted' && entry.wasClean === false))
  assert.ok(f.logs.every((entry) => taskDiagnosticSchema.safeParse(entry).success))
  assert.equal(JSON.stringify(f.logs).includes('SECRET'), false)
})
