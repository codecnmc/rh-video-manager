import { z } from 'zod'
import { createHash } from 'node:crypto'
import type { TaskDiagnostic } from '../../../shared/contracts/task-diagnostics'
import type { PreviewEvent, PreviewKind, PreviewMedia, PreviewSnapshot } from '../../../shared/contracts/preview'
import type { PreviewSession, PreviewSessionOptions } from '../../modules/jobs'
import { mergeTaskConsumption } from '../../modules/jobs'
import { allowedMediaUrl, allowedSocketUrl, parseOutput, inspectSampling } from './preview-protocol'
import { resolveVideoOutput, outputLabel, inspectWorkflowPreview, restoreWorkflowPreviewDefinition, type WorkflowPreviewDefinition } from './workflow-preview'
import { parseTaskConsumption } from './task-consumption'
import { observeHandshake } from './socket-diagnostics'

const eventSchema = z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) })
const querySchema = z.object({
  taskId: z.string(), status: z.string(), results: z.array(z.object({ url: z.string(), outputType: z.string(), nodeId: z.string().max(100).nullable().optional() })).max(5000).nullable().optional()
})
const legacySchema = z.object({ code: z.number(), data: z.unknown() })
const socketSchema = z.object({ netWssUrl: z.string().nullable().optional() })
const outputResultsSchema = z.array(z.object({ nodeId: z.string().max(100), fileUrl: z.string().max(10000),
  fileType: z.string().max(100), taskCostTime: z.string().max(30).optional() })).max(5000)
const terminal = new Set(['success', 'failed', 'cancelled'])
const socketEventTypes = new Set(['progress', 'progress_state', 'kj_preview_override', 'executed', 'execution_success',
  'execution_start', 'execution_cached', 'execution_error', 'execution_interrupted', 'executing', 'status'])

export class RunningHubPreviewSession implements PreviewSession {
  private state: PreviewSnapshot
  private socket: WebSocket | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null
  private releaseHandshake?: () => void
  private lastSocketHash = ''
  private watchdogTimer: ReturnType<typeof setInterval> | null = null
  private watchBaseline = Date.now()
  private nextDecisionAt = this.watchBaseline + 180000
  private lastMediaAt = 0
  private lastMessageAt = 0
  private lastQueryAt = 0
  private lastMonitorLogAt = 0
  private socketAttempt = 0
  private socketRetryAt = 0
  private decisionController: AbortController | null = null
  private stopped = false
  private cancelPending?: Promise<void>
  private failures = 0
  private resultAttempts = 0
  private polling: Promise<void> | null = null
  private repollRequested = false
  private controller = new AbortController()
  private credential: string
  private workflow: WorkflowPreviewDefinition | null = null
  private readonly emit: (event: PreviewEvent) => void
  private readonly workflowDefinition: string | undefined
  private readonly diagnose: PreviewSessionOptions['diagnose']
  private readonly confirmStall: PreviewSessionOptions['confirmStall']

  constructor(options: PreviewSessionOptions) {
    this.state = options.initial
    this.credential = options.credential
    this.emit = options.emit
    this.workflowDefinition = options.workflowDefinition
    this.diagnose = options.diagnose
    this.confirmStall = options.confirmStall
  }

  snapshot(): PreviewSnapshot { return structuredClone(this.state) }

  private log(entry: Omit<TaskDiagnostic, 'id' | 'taskId'>): void {
    try { this.diagnose?.({ ...entry, id: this.state.id, taskId: this.state.taskId }) }
    catch { /* 诊断失败不能改变任务状态。 */ }
  }

  private update(patch: Partial<PreviewSnapshot>): void {
    if (this.stopped) return
    this.state = { ...this.state, ...patch }
    if (terminal.has(this.state.remoteStatus) || this.state.cancelState === 'requested') {
      this.clearWatchdog()
      this.state.previewMonitoring = null
    } else if (this.state.previewMonitoring?.staleSince && !this.state.final && this.state.cancelState === 'none') {
      // 普通进度或重连成功不能把旧画面重新标成实时采样。
      this.state.stage = '预览长时间未更新，轮询查询中'
      this.state.notice = this.staleNotice()
    }
    const { sampling: _sampling, draft: _draft, final: _final, ...state } = this.state
    this.emit({ type: 'state', state })
  }

  private media(kind: PreviewKind | 'segment', media: PreviewMedia): void {
    if (this.stopped) return
    if (kind === 'segment') {
      const videos = this.state.resultVideos ?? []
      const index = videos.findIndex((item) => item.source === media.source)
      if (index >= 0 && videos[index]?.outputLabel === media.outputLabel) return
      const next = [...videos]
      if (index < 0) next.push(media)
      else next[index] = media
      this.lastMediaAt = Date.now()
      this.nextDecisionAt = this.lastMediaAt + 180000
      this.decisionController?.abort()
      this.update({ resultVideos: next.slice(0, 100), previewMonitoring: this.monitoring() })
      return
    }
    if (this.state[kind]?.source === media.source && (kind !== 'final' || this.state.draft?.source !== media.source)) return
    const recovering = Boolean(this.state.previewMonitoring?.staleSince)
    this.lastMediaAt = Date.now()
    this.nextDecisionAt = this.lastMediaAt + 180000
    this.decisionController?.abort()
    this.state[kind] = media
    if (kind === 'final' && this.state.draft?.source === media.source) this.state.draft = null
    this.emit({ type: 'media', id: this.state.id, kind, media })
    if (!terminal.has(this.state.remoteStatus) && this.state.cancelState !== 'requested') {
      if (recovering) this.log({ event: 'monitor', reason: 'recovered', role: kind, ...this.monitoring() })
      this.update({ previewMonitoring: { ...this.monitoring(), mode: this.socket?.readyState === WebSocket.OPEN ? 'websocket' : 'polling' }, notice: '',
        stage: kind === 'final' ? '已取得成片，继续核对远端状态' : kind === 'draft' ? '低清视频已就绪，等待最终成片'
          : media.outputLabel ? `${media.outputLabel} · ${this.state.samplingStep}/${this.state.samplingTotal} 步`
          : this.state.draft ? '低清已就绪，继续处理最终成片' : '采样中' })
    }
  }

  start(): void {
    if (this.stopped || this.watchdogTimer) return
    // 恢复历史任务给予本次监听完整观察窗口，不把离线时间当成新故障。
    this.watchBaseline = Date.now()
    this.nextDecisionAt = this.watchBaseline + 180000
    this.state.previewMonitoring = null
    if (!terminal.has(this.state.remoteStatus) && this.state.cancelState !== 'requested') {
      this.watchdogTimer = setInterval(() => {
        try { this.checkStall() }
        catch { this.log({ event: 'monitor', reason: 'handler-error' }) }
      }, 5000)
    }
    void this.initialize()
  }

  private monitoring(): NonNullable<PreviewSnapshot['previewMonitoring']> {
    return { mode: this.state.previewMonitoring?.staleSince || this.socket?.readyState !== WebSocket.OPEN ? 'polling' : 'websocket',
      ...(this.lastMediaAt ? { lastMediaAt: new Date(this.lastMediaAt).toISOString() } : {}),
      ...(this.lastMessageAt ? { lastMessageAt: new Date(this.lastMessageAt).toISOString() } : {}),
      ...(this.lastQueryAt ? { lastQueryAt: new Date(this.lastQueryAt).toISOString() } : {}) }
  }

  private staleNotice(): string {
    const elapsed = Math.floor((Date.now() - Math.max(this.lastMediaAt, this.watchBaseline)) / 1000)
    const latest = this.lastMediaAt ? `最后画面：${new Date(this.lastMediaAt).toLocaleTimeString('zh-CN', { hour12: false })}` : '本次监听尚未收到新画面'
    return `预览已连续 ${elapsed} 秒未更新（${latest}）。正在轮询平台状态和视频结果；轮询无法补回中间采样画面，不能据此判定远端已停止计费。`
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer)
    this.watchdogTimer = null
    this.decisionController?.abort()
  }

  private checkStall(): void {
    if (this.stopped || terminal.has(this.state.remoteStatus) || this.state.cancelState === 'requested' || this.state.final) return
    const now = Date.now()
    // 平台明确仍在排队且查询正常时，不把正常排队误报为采样卡死。
    if (this.state.remoteStatus === 'queued' && this.lastQueryAt && now - this.lastQueryAt < 60000) return
    const elapsed = now - Math.max(this.lastMediaAt, this.watchBaseline)
    if (now - this.lastMonitorLogAt >= 60000) {
      this.lastMonitorLogAt = now
      this.log({ event: 'monitor', reason: elapsed >= 60000 ? 'stale' : 'accepted', durationMs: elapsed, ...this.monitoring() })
    }
    if (elapsed < 60000) return
    this.update({ previewMonitoring: { ...this.monitoring(), mode: 'polling',
      staleSince: this.state.previewMonitoring?.staleSince ?? new Date(Math.max(this.lastMediaAt, this.watchBaseline) + 60000).toISOString(),
      awaitingDecision: Boolean(this.decisionController && !this.decisionController.signal.aborted) } })
    // 独立看门狗不等待 fetch 或轮询，查询超时也能按时询问。
    if (now >= this.nextDecisionAt && !this.decisionController && this.confirmStall && this.state.cancelState === 'none') {
      void this.askToStop().catch(() => this.log({ event: 'monitor', reason: 'handler-error' }))
    }
  }

  private async askToStop(): Promise<void> {
    const confirm = this.confirmStall
    const monitoring = this.state.previewMonitoring
    if (!confirm || !monitoring) return
    const decision = new AbortController()
    this.decisionController = decision
    let cancelling = false
    try {
      this.update({ previewMonitoring: { ...monitoring, awaitingDecision: true } })
      this.log({ event: 'monitor', reason: 'confirmation', durationMs: Date.now() - Math.max(this.lastMediaAt, this.watchBaseline), ...this.monitoring() })
      const cancel = await confirm(this.snapshot(), decision.signal)
      // 弹窗期间有新媒体、任务结束或退出时，旧决定失效，不得取消已恢复的任务。
      if (decision.signal.aborted || this.stopped || terminal.has(this.state.remoteStatus) || this.state.cancelState !== 'none' || this.state.final) return
      this.log({ event: 'monitor', reason: cancel ? 'cancel' : 'continue', ...this.monitoring() })
      if (cancel) { cancelling = true; await this.cancel() }
    } catch {
      if (!decision.signal.aborted && !this.stopped) this.log({ event: 'monitor', reason: cancelling ? 'cancel-error' : 'confirmation-failed' })
    } finally {
      if (this.decisionController === decision) this.decisionController = null
      this.nextDecisionAt = Date.now() + 180000
      if (!this.stopped && !terminal.has(this.state.remoteStatus) && this.state.cancelState !== 'requested' && this.state.previewMonitoring) {
        this.update({ previewMonitoring: { ...this.state.previewMonitoring, awaitingDecision: false } })
      }
    }
  }

  private async initialize(): Promise<void> {
    if (this.state.remoteStatus === 'cancelled' || this.state.cancelState === 'requested') {
      this.update({ connection: 'completed', stage: this.state.cancelState === 'requested' ? '已取消' : '远端任务已取消',
        notice: this.state.cancelState === 'requested' ? '平台已接受取消请求，不再自动核实；不保证退款' : '' })
      this.credential = ''
      return
    }
    try {
      if (this.workflowDefinition) {
        this.workflow = restoreWorkflowPreviewDefinition(JSON.parse(this.workflowDefinition) as unknown)
      } else {
        const result = await this.request('/api/openapi/getJsonApiFormat', {
          apiKey: this.credential, workflowId: this.state.workflowId
        })
        if (this.stopped) return
        this.workflow = inspectWorkflowPreview(result)
      }
      this.update({ capabilities: this.workflow.capabilities })
      for (const nodeId of this.workflow.samplingNodes) this.log({ event: 'workflow', nodeId, role: 'sampling' })
      for (const output of this.workflow.videoOutputs) this.log({ event: 'workflow', nodeId: output.nodeId, role: output.kind })
    } catch {
      if (this.stopped) return
      this.log({ event: 'workflow', reason: 'schema' })
      this.update({
        capabilities: { status: 'failed', sampling: null, draft: null, final: null, unclassifiedOutputs: 0 },
        notice: '线上工作流读取失败，预览能力未确认；继续查询任务，不使用本地参考节点'
      })
    }
    await this.poll()
  }

  stop(): void {
    if (this.stopped) return
    this.log({ event: 'socket', reason: 'local-stop', socketAttempt: this.socketAttempt, ...this.monitoring() })
    this.stopped = true
    this.clearWatchdog()
    this.credential = ''
    this.controller.abort()
    if (this.timer) clearTimeout(this.timer)
    this.closeSocket()
  }

  private async request(path: string, body: Record<string, unknown>): Promise<unknown> {
    const endpoint = path.endsWith('/query') ? 'query' : path.endsWith('/outputs') ? 'outputs' : path.endsWith('/cancel') ? 'cancel' : 'workflow'
    let reason: TaskDiagnostic['reason'] = 'network'
    const startedAt = Date.now()
    try {
      const response = await fetch(`https://www.runninghub.cn${path}`, {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.credential}` },
        body: JSON.stringify(body), signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(20000)])
      })
      this.log({ event: 'request', endpoint, httpStatus: response.status, durationMs: Date.now() - startedAt })
      if (!response.ok) { reason = 'http'; throw new Error('RunningHub 请求未成功') }
      const text = await response.text()
      if (text.length > 2 * 1024 * 1024) { reason = 'oversized'; throw new Error('任务查询响应过大') }
      reason = 'json'
      return JSON.parse(text) as unknown
    } catch (error) {
      this.log({ event: 'request-error', endpoint, reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : reason, durationMs: Date.now() - startedAt })
      throw error
    }
  }

  private poll(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.polling) return this.polling
    // 取消回执可触发即时复查，但不能与原轮询并行，避免旧响应回写覆盖新终态。
    this.polling = this.pollOnce().finally(() => {
      this.polling = null
      if (this.repollRequested && !this.stopped && !terminal.has(this.state.remoteStatus)) {
        this.repollRequested = false
        if (this.timer) clearTimeout(this.timer)
        void this.poll()
      }
    })
    return this.polling
  }

  private async pollOnce(): Promise<void> {
    if (this.stopped || this.state.cancelState === 'requested') return
    try {
      const result = querySchema.parse(await this.request('/openapi/v2/query', { taskId: this.state.taskId }))
      if (this.stopped || this.snapshot().cancelState === 'requested') return
      if (result.taskId !== this.state.taskId) {
        this.log({ event: 'query', reason: 'task-mismatch' })
        throw new Error('查询返回任务不匹配')
      }
      const status = result.status.trim().toUpperCase()
      const reportedStatus = status === 'SUCCESS' ? 'success' : status === 'FAILED' ? 'failed'
        : status === 'CANCELLED' || status === 'CANCELED' ? 'cancelled'
        : status === 'RUNNING' ? 'running' : status === 'QUEUED' || status === 'CREATE' ? 'queued' : 'unknown'
      // 已确认终态的历史结果补查不得因平台过期/滞后响应重新占用并发。
      const remoteStatus = terminal.has(this.state.remoteStatus) ? this.state.remoteStatus : reportedStatus
      const now = new Date().toISOString()
      this.lastQueryAt = Date.now()
      if (remoteStatus === 'queued') {
        this.watchBaseline = Date.now()
        this.nextDecisionAt = this.watchBaseline + 180000
        this.decisionController?.abort()
        this.update({ previewMonitoring: this.monitoring(), stage: '远端排队中', notice: '' })
      }
      if (this.state.remoteStatus === 'queued' && remoteStatus !== 'queued') {
        this.watchBaseline = Date.now()
        this.nextDecisionAt = this.watchBaseline + 180000
      }
      this.log({ event: 'query', remoteStatus: reportedStatus, count: result.results?.length ?? 0 })
      this.update({ remoteStatus,
        ...(remoteStatus === 'running' && !this.state.runningObservedAt ? { runningObservedAt: now } : {}),
        ...(terminal.has(remoteStatus) && !this.state.completedAt ? { completedAt: now } : {}) })
      // WebSocket 不稳定时，轮询也接纳平台已经返回的视频；不猜测中间采样地址。
      if (!terminal.has(remoteStatus)) {
        const videos: PreviewMedia[] = []
        for (const output of result.results ?? []) {
          const entry = this.workflow && resolveVideoOutput(output.url, this.workflow, output.nodeId)
          const role = entry?.kind
          if (output.outputType.toLowerCase() !== 'mp4') {
            this.log({ event: 'output', endpoint: 'query', reason: 'unsupported-type' })
            continue
          }
          if (!allowedMediaUrl(output.url)) {
            this.log({ event: 'output', endpoint: 'query', reason: 'domain-rejected' })
            continue
          }
          const media: PreviewMedia = { source: output.url, outputLabel: outputLabel(entry?.prefix), mime: 'video/mp4', receivedAt: now }
          videos.push(media)
          if (!(this.state.resultVideos ?? []).some((item) => item.source === media.source)) {
            this.log({ event: 'output', endpoint: 'query', reason: 'accepted', role: role ?? 'unclassified' })
          }
          if (role) this.media(role, media)
        }
        const existing = this.state.resultVideos ?? []
        const added = videos.filter((media) => !existing.some((item) => item.source === media.source))
        if (added.length) {
          this.lastMediaAt = Date.now()
          this.nextDecisionAt = this.lastMediaAt + 180000
          this.decisionController?.abort()
          this.update({ resultVideos: [...existing, ...added].slice(0, 100), previewMonitoring: this.monitoring(),
            stage: this.state.final ? '已取得成片，继续核对远端状态' : '已取得平台视频，继续核对远端状态', notice: '' })
        }
      }
      if (remoteStatus === 'cancelled') {
        this.update({ connection: 'completed', stage: '远端任务已取消', notice: '' })
        this.closeSocket()
        this.credential = ''
        return
      }
      if (terminal.has(remoteStatus)) {
        // V2 返回的有效地址先保存并展示，不能让角色分类或旧接口耗时查询阻塞媒体。
        let rejectedVideos = 0
        const resultVideos: PreviewMedia[] = []
        for (const output of result.results ?? []) {
          let host: string | undefined
          try { host = new URL(output.url).hostname } catch { /* 仅记录拒绝原因。 */ }
          const nodeId = output.nodeId && /^[A-Za-z0-9_-]{1,100}$/.test(output.nodeId) ? output.nodeId : undefined
          if (output.outputType.toLowerCase() !== 'mp4') {
            this.log({ event: 'output', nodeId, host, reason: 'unsupported-type' })
            continue
          }
          if (!allowedMediaUrl(output.url)) {
            rejectedVideos += 1
            this.log({ event: 'output', nodeId, host, reason: host ? 'domain-rejected' : 'invalid-url' })
            continue
          }
          const entry = this.workflow && resolveVideoOutput(output.url, this.workflow, output.nodeId)
          const role = entry?.kind
          const media: PreviewMedia = { source: output.url, outputLabel: outputLabel(entry?.prefix), mime: 'video/mp4', receivedAt: now }
          resultVideos.push(media)
          this.log({ event: 'output', nodeId, host, role: role ?? 'unclassified', reason: 'accepted' })
          if (role) this.media(role, media)
        }
        if (resultVideos.length) {
          const unique = [...new Map([...(this.state.resultVideos ?? []), ...resultVideos].map((media) => [media.source, media])).values()]
          this.update({ resultVideos: unique.slice(0, 100) })
        }
        this.update({ connection: 'completed', stage: remoteStatus === 'success' ? '远端任务已完成' : '远端任务失败', notice: '' })
        // 旧接口补充费用、节点身份和平台耗时；其失败不能推翻 V2 已确认的终态。
        try {
          const legacy = legacySchema.parse(await this.request('/task/openapi/outputs', { apiKey: this.credential, taskId: this.state.taskId }))
          if (this.stopped) return
          const outputs = outputResultsSchema.safeParse(legacy.data)
          if (remoteStatus === 'success' && legacy.code === 0 && Array.isArray(legacy.data)) {
            this.update({ consumption: mergeTaskConsumption(this.state.consumption, parseTaskConsumption(legacy.data)) })
          }
          this.log({ event: 'request', endpoint: 'outputs', platformCode: legacy.code, count: outputs.success ? outputs.data.length : 0 })
          if (legacy.code === 0 && outputs.success) {
            const times = new Set(outputs.data.flatMap((output) => output.taskCostTime && /^\d+(?:\.\d+)?$/.test(output.taskCostTime)
              && Number.isFinite(Number(output.taskCostTime)) && Number(output.taskCostTime) > 0 ? [Number(output.taskCostTime)] : []))
            if (times.size === 1) this.update({ executionSeconds: [...times][0] })
            for (const output of outputs.data) {
              const entry = this.workflow?.videoOutputs.find((item) => item.nodeId === output.nodeId)
              const role = entry?.kind
              if (role && output.fileType.toLowerCase() === 'mp4' && allowedMediaUrl(output.fileUrl)) {
                this.media(role, { source: output.fileUrl, outputLabel: outputLabel(entry?.prefix), mime: 'video/mp4', receivedAt: now })
              }
            }
          }
        } catch (error) { this.log({ event: 'legacy-error', reason: error instanceof z.ZodError ? 'schema' : 'network' }) }
        if (this.stopped) return
        const partial = remoteStatus === 'success' && !this.state.final &&
          (this.state.draft?.outputLabel || this.state.resultVideos?.some((item) => item.outputLabel))
        this.update({
          connection: 'completed', stage: partial ? '任务已结束，成片未返回' : remoteStatus === 'success' ? '远端任务已完成' : '远端任务失败',
          notice: remoteStatus === 'success' && !this.state.final ? rejectedVideos > 0
            ? `平台返回的视频中有 ${rejectedVideos} 个地址被安全规则拒绝，请查看任务诊断日志`
            : partial ? '已收到部分视频，平台暂未返回成片'
            : this.state.resultVideos?.length
            ? '已取得平台视频地址，低清与成片角色尚未分类；可查看下方平台视频输出'
            : '任务已完成，平台暂未返回可识别的视频地址' : ''
        })
        this.log({ event: 'summary', reason: this.state.final ? 'complete' : 'missing-final', count: this.state.resultVideos?.length ?? 0 })
        if (this.workflow?.capabilities.sampling && !this.state.sampling) this.log({ event: 'sampling', reason: 'missing-sampling', count: 0 })
        const missingMedia = remoteStatus === 'success' && (this.workflow?.capabilities.final && !this.state.final || this.workflow?.capabilities.draft && !this.state.draft)
        if (missingMedia && ++this.resultAttempts < 3) {
          this.timer = setTimeout(() => void this.poll(), 5000)
          return
        }
        this.closeSocket()
        this.credential = ''
        return
      }
      // 取消受理后只核对任务终态，预览输出接口不可用不能拖慢取消确认。
      if (this.state.cancelState === 'requested') return
      const canPreview = this.workflow && (this.workflow.samplingNodes.length > 0 || this.workflow.videoOutputs.length > 0)
      if (!canPreview) this.update({ connection: 'connected', stage: remoteStatus === 'queued' ? '远端排队中' : '正在查询远端任务' })
      if (canPreview && Date.now() >= this.socketRetryAt && (!this.socket || this.socket.readyState === WebSocket.CLOSED)) {
        // 仅此兼容路径获取 netWssUrl；业务终态始终来自 V2，不把旧 outputs 当新查询结构。
        const legacy = legacySchema.parse(await this.request('/task/openapi/outputs', { apiKey: this.credential, taskId: this.state.taskId }))
        if (this.stopped || this.snapshot().cancelState === 'requested') return
        const connection = socketSchema.safeParse(legacy.data)
        const url = connection.success ? connection.data.netWssUrl : null
        this.log({ event: 'request', endpoint: 'outputs', platformCode: legacy.code })
        if (url) {
          if (!allowedSocketUrl(url)) {
            this.log({ event: 'socket', reason: 'domain-rejected' })
            throw new Error('平台返回的监听域名尚未获准')
          }
          this.openSocket(url)
        } else {
          this.log({ event: 'socket', reason: connection.success ? 'missing-socket' : 'schema' })
          this.update({ connection: 'connecting', stage: remoteStatus === 'queued' ? '远端排队中' : '等待平台分配预览连接' })
        }
      }
      this.failures = 0
    } catch (error) {
      if (this.stopped) return
      this.log({ event: 'query', reason: error instanceof z.ZodError ? 'schema' : 'network' })
      if (this.snapshot().cancelState === 'requested') return
      this.failures += 1
      if (terminal.has(this.state.remoteStatus) && this.failures >= 3) {
        this.update({ connection: 'completed', notice: '保留已确认的任务终态，结果补查失败；请检查原账号权限或平台结果有效期' })
        this.closeSocket()
        this.credential = ''
        return
      }
      this.update({
        connection: 'reconnecting',
        previewMonitoring: { ...this.state.previewMonitoring, ...this.monitoring(), mode: 'polling' },
        notice: this.state.cancelState === 'requested'
          ? '取消已受理，但远端终态查询失败；不会自动重提，请核对原任务状态'
          : '查询或预览连接不可用，将继续查询；如持续失败请检查 Key、任务归属及平台连接支持'
      })
    }
    if (!this.stopped && this.snapshot().cancelState !== 'requested') this.timer = setTimeout(() => void this.poll(), Math.min(30000, 5000 * Math.max(1, this.failures)))
  }

  private closeSocket(): void {
    this.releaseHandshake?.()
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer)
    this.socket?.close()
    this.socket = null
  }

  private openSocket(url: string): void {
    if (this.stopped) return
    const attempt = ++this.socketAttempt
    const address = new URL(url)
    const fingerprint = createHash('sha256').update(url).digest('hex')
    const context = { event: 'socket' as const, socketAttempt: attempt, host: address.hostname,
      ...(/^\d{1,30}$/.test(this.state.workflowId) ? { workflowId: this.state.workflowId } : {}),
      ...(this.lastSocketHash ? { sameSocketUrl: fingerprint === this.lastSocketHash } : {}) }
    this.lastSocketHash = fingerprint
    this.log({ ...context, reason: 'connecting', socketPhase: 'handshake', remoteStatus: this.state.remoteStatus })
    this.releaseHandshake?.()
    const diagnostic = observeHandshake(address)
    this.releaseHandshake = diagnostic.finish
    let socket: WebSocket
    try { socket = new WebSocket(url) }
    catch (error) {
      const failure = diagnostic.failure(false, false, error)
      this.log({ ...context, reason: 'network', socketPhase: 'create', ...failure.fields })
      this.socketRetryAt = Date.now() + 15000
      this.update({ connection: 'reconnecting', notice: `第 ${attempt} 次预览连接创建失败 · ${failure.description}，正在轮询平台状态` })
      return
    }
    this.socket = socket
    let openedAt = 0
    let handshakeTimedOut = false
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer)
    this.handshakeTimer = setTimeout(() => {
      if (this.socket === socket && socket.readyState === WebSocket.CONNECTING) {
        this.log({ ...context, reason: 'timeout', socketPhase: 'handshake', durationMs: 20000,
          ...diagnostic.failure(false, true).fields })
        handshakeTimedOut = true
        socket.close()
      }
    }, 20000)
    socket.addEventListener('open', () => {
      if (this.stopped || this.socket !== socket) return
      if (this.handshakeTimer) clearTimeout(this.handshakeTimer)
      openedAt = Date.now()
      this.log({ ...context, reason: 'accepted', socketPhase: 'handshake', ...diagnostic.finish() })
      this.update({ connection: 'connected', notice: '', stage: this.state.sampling ? this.state.stage : '等待工作流预览',
        previewMonitoring: { ...this.state.previewMonitoring, ...this.monitoring() } })
    })
    socket.addEventListener('message', (event) => {
      if (this.stopped || this.socket !== socket) return
      this.lastMessageAt = Date.now()
      if (typeof event.data !== 'string') {
        const length = event.data instanceof Blob ? event.data.size : event.data instanceof ArrayBuffer ? event.data.byteLength : 0
        this.log({ event: 'socket-message', sourceEvent: 'binary', reason: 'unsupported-type', payloadLength: length, socketAttempt: attempt })
        return
      }
      const length = event.data.length
      if (length > 25 * 1024 * 1024) { this.log({ event: 'socket-message', reason: 'oversized', payloadLength: length, socketAttempt: attempt }); return }
      let value: unknown
      try { value = JSON.parse(event.data) as unknown }
      catch { this.log({ event: 'socket-message', reason: 'json', payloadLength: length, socketAttempt: attempt }); return }
      try { this.receive(value, length) }
      catch { this.log({ event: 'socket-message', reason: 'handler-error', payloadLength: length, socketAttempt: attempt }) }
    })
    const phase = (): 'stream' | 'handshake' => openedAt ? 'stream' : 'handshake'
    let retryScheduled = false
    const disconnected = (code?: number) => {
      if (this.stopped || this.socket !== socket || terminal.has(this.state.remoteStatus) || this.state.cancelState === 'requested') return
      if (this.handshakeTimer) clearTimeout(this.handshakeTimer)
      if (!retryScheduled) this.socketRetryAt = Date.now() + 15000
      retryScheduled = true
      const failure = diagnostic.failure(Boolean(openedAt), handshakeTimedOut)
      const stage = openedAt ? '预览流断开' : '预览握手失败'
      const detail = code ? ` · 关闭码 ${code}` : ''
      this.update({ connection: 'reconnecting', previewMonitoring: { ...this.state.previewMonitoring, ...this.monitoring(), mode: 'polling' },
        stage: this.state.remoteStatus === 'running' ? '平台运行中，预览重连中' : this.state.stage,
        notice: `${stage}（第 ${attempt} 次）· ${failure.description}${detail}。正在轮询状态和成片，约 15 秒后重连。` })
    }
    socket.addEventListener('error', (event) => {
      const failure = diagnostic.failure(Boolean(openedAt), handshakeTimedOut, 'error' in event ? event.error : undefined)
      this.log({ ...context, reason: 'network', socketPhase: phase(), ...failure.fields, ...this.monitoring() })
      disconnected()
    })
    socket.addEventListener('close', (event) => {
      // 关闭文本可能包含签名、路径或凭证，只记录是否提供，保留安全的数字关闭码。
      const local = this.stopped || this.state.cancelState === 'requested' || terminal.has(this.state.remoteStatus)
      const fields = local ? diagnostic.finish() : diagnostic.failure(Boolean(openedAt), handshakeTimedOut).fields
      this.log({ ...context, reason: 'closed', socketPhase: phase(), ...fields, closeCode: event.code, remoteStatus: this.state.remoteStatus,
        closeReason: event.reason ? 'provided-redacted' : 'empty', wasClean: event.wasClean,
        closeOrigin: this.stopped ? 'local-stop' : this.state.cancelState === 'requested' ? 'cancel'
          : terminal.has(this.state.remoteStatus) ? 'terminal' : handshakeTimedOut ? 'handshake-timeout' : 'transport',
        durationMs: openedAt ? Math.max(0, Date.now() - openedAt) : 0, ...this.monitoring() })
      disconnected(event.code)
    })
  }

  private receive(value: unknown, payloadLength: number): void {
    if (this.state.remoteStatus === 'cancelled' || this.state.cancelState === 'requested') return
    const result = eventSchema.safeParse(value)
    if (!result.success) { this.log({ event: 'socket-message', reason: 'schema', payloadLength, socketAttempt: this.socketAttempt }); return }
    const { type, data } = result.data
    const sourceEvent = socketEventTypes.has(type) ? type as TaskDiagnostic['sourceEvent'] : 'other'
    this.log({ event: 'socket-message', sourceEvent, payloadLength, socketAttempt: this.socketAttempt,
      ...(sourceEvent === 'other' ? { eventTypeHash: createHash('sha256').update(type).digest('hex').slice(0, 16) } : {}),
      reason: sourceEvent === 'other' ? 'unknown-event' : 'accepted' })
    if (typeof data.taskId === 'string' && data.taskId !== this.state.taskId) {
      this.log({ event: 'socket-message', sourceEvent, reason: 'task-mismatch' })
      return
    }
    if (type === 'kj_preview_override') {
      const inspected = this.workflow ? inspectSampling(data, this.workflow) : { sampling: null, reason: 'schema' as const }
      const { sampling } = inspected
      const nodeId = String(data.node_id ?? '')
      this.log({ event: 'sampling', sourceEvent, reason: inspected.reason, count: sampling?.media ? 1 : 0,
        ...(this.workflow?.samplingNodes.includes(nodeId) ? { nodeId } : {}),
        ...(sampling ? { step: sampling.step, total: sampling.total } : {}),
        ...(sampling?.media ? { mime: sampling.media.mime } : {}),
        payloadLength: typeof data.image === 'string' ? data.image.length : 0 })
      if (!sampling) return
      this.update({ step: sampling.step, total: sampling.total, samplingStep: sampling.step, samplingTotal: sampling.total,
        ...(!this.state.runningObservedAt && !terminal.has(this.state.remoteStatus) ? { runningObservedAt: new Date().toISOString() } : {}),
        ...(sampling.media ? { stage: this.state.draft ? '低清已就绪，继续处理最终成片' : '采样中', notice: '' } : {}) })
      if (sampling.media) {
        const label = this.workflow?.samplingLabels?.[nodeId]
        this.media('sampling', label ? { ...sampling.media, outputLabel: label } : sampling.media)
      }
    } else if (type === 'executed' && typeof data.node === 'string') {
      const output = this.workflow ? parseOutput(data.node, data.output, this.workflow) : null
      if (output) {
        this.log({ event: 'output', sourceEvent, reason: 'accepted', role: output.kind })
        this.media(output.kind, output.media)
        if (output.kind === 'draft') this.update({ stage: '低清视频已就绪，等待最终成片' })
      } else this.log({ event: 'output', sourceEvent, reason: 'schema' })
    } else if (type === 'progress' && typeof data.value === 'number' && typeof data.max === 'number') {
      if (Number.isFinite(data.value) && Number.isFinite(data.max) && data.value >= 0 && data.max > 0) {
        this.log({ event: 'socket-message', sourceEvent, step: data.value, total: data.max })
        this.update({ step: Math.min(data.value, data.max), total: data.max })
      } else this.log({ event: 'socket-message', sourceEvent, reason: 'schema' })
    } else if (type === 'execution_success') {
      this.update({ stage: '执行结束，正在核对远端结果' })
    } else if (type === 'progress_state') {
      this.log({ event: 'socket-message', sourceEvent, reason: 'unsupported-type' })
    } else if (type === 'progress' || type === 'executed') {
      this.log({ event: 'socket-message', sourceEvent, reason: 'schema' })
    }
  }

  cancel(): Promise<void> {
    // 退出与手动取消共用同一个请求，等待平台响应后再释放监听。
    return this.cancelPending ??= this.requestCancel().finally(() => { this.cancelPending = undefined })
  }

  private async requestCancel(): Promise<void> {
    if (!this.stopped && this.state.cancelState === 'requested') return
    if (this.stopped || terminal.has(this.state.remoteStatus) || !this.credential) throw new Error('该任务不能再请求取消')
    this.update({ cancelState: 'requesting' })
    try {
      const response = z.object({ code: z.number() }).parse(await this.request('/task/openapi/cancel', {
        apiKey: this.credential, taskId: this.state.taskId
      }))
      this.log({ event: 'request', endpoint: 'cancel', platformCode: response.code })
      if (terminal.has(this.state.remoteStatus) || this.stopped) return
      if (response.code !== 0) {
        this.update({ cancelState: 'rejected', notice: '取消被平台拒绝，请核对原账户和任务；任务状态继续查询' })
        throw new Error('平台未接受取消请求')
      }
      this.update({ cancelState: 'requested', cancelRequestedAt: new Date().toISOString(), connection: 'completed', stage: '已取消', notice: '平台已接受取消请求，本地占位已释放；不再自动核实，不保证退款' })
      if (this.timer) clearTimeout(this.timer)
      this.closeSocket()
      this.repollRequested = false
      this.credential = ''
    } catch {
      if (terminal.has(this.state.remoteStatus) || this.stopped) return
      if (this.state.cancelState !== 'rejected') this.update({ cancelState: 'uncertain', notice: '取消结果不明，继续查询；请勿重复生成' })
      throw new Error('取消结果未确认，请查看任务状态')
    }
  }
}
