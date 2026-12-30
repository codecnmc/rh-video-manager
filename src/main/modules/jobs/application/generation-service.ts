import { scheduleGenerationSchema, submitGenerationSchema, type QueueCommand, type ScheduleGeneration, type SubmitGeneration } from '../../../../shared/contracts/generation'
import type { PreviewEvent, PreviewSnapshot } from '../../../../shared/contracts/preview'
import { directorPrompts, plannedVideoSeconds } from '../../../../shared/director-plan'
import { h3PromptSchema } from '../../../../shared/contracts/h3'
import { directorInputSchema, directorWorkflowIds, directorWorkflows } from '../../../../shared/contracts/video'
import { continuousShotInputSchema } from '../../../../shared/contracts/continuity'
import type { GenerationContext, GenerationGateway, GenerationRecord, GenerationRepository, FinalVideoArchive } from '../ports/generation'
import { GenerationRejectedError } from '../ports/generation'
import type { PreviewService } from './preview-service'
import { consumptionFilterSchema, taskConsumptionSchema, type ConsumptionFilter, type ConsumptionLedger } from '../../../../shared/contracts/consumption'
import { sumDecimals } from '../../accounts'
import { mergeTaskConsumption } from '../domain/task-consumption'
import { VideoSubmissionGrant } from './video-submission-grant'

const terminal = (task: PreviewSnapshot) => Boolean(task.manualCancellationConfirmedAt) || task.remoteStatus === 'success' || task.remoteStatus === 'failed' || task.remoteStatus === 'cancelled'

export class GenerationService {
  private readonly videoChecks = new Map<string, () => void>()

  createVideoGrant(id: string, limit: number, workflowIds: string[]) {
    return new VideoSubmissionGrant(id, limit, workflowIds, this.context, (key) => this.findJob(key),
      () => {
        const loads = new Map<string, number>()
        for (const { preview } of this.repository.list()) {
          if (!terminal(preview) && !preview.localReservationReleasedAt) {
            loads.set(preview.accountId, (loads.get(preview.accountId) ?? 0) + 1)
          }
        }
        return loads
      },
      (grantId) => {
        for (const key of this.videoChecks.keys()) {
          const job = this.findJob(key)
          if (job?.videoAudit?.grantId !== grantId) continue
          this.videoChecks.delete(key)
          if (job.phase === 'waiting') this.updateWaiting(job, true, '视频授权已结束，请取消等待并重新授权')
        }
      },
      (input, audit, check) => this.prepareSubmission(input, true, { audit, check }))
  }

  private checkVideoGrant(job: GenerationRecord) {
    if (!job.videoAudit) return
    const check = this.videoChecks.get(job.id)
    if (!check) throw new Error('视频授权已失效，请取消等待任务并重新授权')
    check()
  }
  private readonly busyAccounts = new Set<string>()
  private readonly busyDrafts = new Set<string>()
  private readonly refreshingResults = new Set<string>()
  private readonly refreshingConsumption = new Set<string>()
  private readonly schedulingAccounts = new Set<string>()
  private readonly schedulingDrafts = new Set<string>()
  private stopped = false
  private exiting = false
  private queueTimer?: ReturnType<typeof setTimeout>
  private readonly checking = new Set<string>()
  private snapshotPaused = false
  private readonly snapshotEvents = new Map<string, PreviewEvent>()
  private readonly archiving = new Map<string, AbortController>()
  private readonly preparingContinuity = new Map<string, AbortController>()
  private readonly continuityOperations = new Map<string, Promise<void>>()
  private readonly archiveTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly repository: GenerationRepository, private readonly context: GenerationContext,
    private readonly gateway: GenerationGateway, private readonly previews: PreviewService,
    private readonly emit: (event: PreviewEvent) => void, private readonly finalArchive?: FinalVideoArchive) {}

  private findJob(id: string): GenerationRecord | undefined {
    if (this.repository.findById) return this.repository.findById(id)
    return this.repository.list().find(job => job.id === id)
  }

  async recheckWorkflow(id: string): Promise<void> {
    const job = this.findJob(id)
    if (!job || job.preview.provider !== 'runninghub' || job.preview.taskId || job.phase !== 'rejected') {
      throw new Error('仅支持重新校验提交前失败的 RunningHub 任务')
    }
    const { accountId, workflowId, workflowConfigId } = job.preview
    const workflow = this.context.workflow(workflowConfigId)
    if (workflow.accountId !== accountId || workflow.workflowId !== workflowId || workflow.provider === 'comfyui') {
      throw new Error('原工作流或所属账号已变更，无法重新校验')
    }
    // 仅获取线上模板并在内存中应用历史参数，不执行上传、创建或入队。
    if (!this.gateway.recheckWorkflow) throw new Error('当前来源不支持工作流校验')
    await this.gateway.recheckWorkflow(workflowId, this.context.credential(accountId), job.draft)
  }

  list(): PreviewSnapshot[] {
    if (this.repository.listPreviews) return this.repository.listPreviews()
    const jobs = this.repository.list()
    return jobs.map((job) => ({ ...job.preview, continuitySourceJobId: this.continuitySource(job, jobs) }))
  }

  listWithPreviews(): PreviewSnapshot[] {
    // 同一任务以落库状态为准，取消或失败后内存监听可能仍停留在旧状态。
    const jobs = this.list()
    const saved = new Set(jobs.map(job => job.id))
    return [...jobs, ...this.previews.list().filter(task => !saved.has(task.id))]
  }

  pendingForDraftDeletion(projectId: string, draftId: string): PreviewSnapshot[] {
    const pending = this.listWithPreviews().filter(task =>
      task.projectId === projectId && task.draftId === draftId && !terminal(task))
    // 排队及提交阶段仍需读取草稿，不能让删除隐式改变待提交的任务。
    for (const task of pending) {
      const job = this.findJob(task.id)
      if (job && ['waiting', 'preparing', 'submitting'].includes(job.phase)) {
        throw new Error('仍有本地排队或正在提交的视频任务，请先取消排队或等待提交结束')
      }
    }
    return pending
  }

  consumptionLedger(raw: ConsumptionFilter): ConsumptionLedger {
    const filter = consumptionFilterSchema.parse(raw)
    const entries = this.repository.list().filter((job) => job.preview.remoteStatus === 'success' && /^\d{8,30}$/.test(job.preview.taskId))
      .map((job) => ({ id: job.id, taskId: job.preview.taskId, projectId: job.preview.projectId,
        accountId: job.preview.accountId, workflowId: job.preview.workflowId, title: job.draft.title,
        submittedAt: job.preview.submittedAt ?? job.createdAt, remoteStatus: job.preview.remoteStatus,
        videoSeconds: job.preview.requestedDuration ?? job.draft.duration,
        executionSeconds: job.preview.executionSeconds ?? null,
        consumption: job.preview.consumption ?? null }))
      .filter((entry) => (!filter.accountId || entry.accountId === filter.accountId) &&
        (!filter.projectId || entry.projectId === filter.projectId) &&
        (!filter.from || Date.parse(entry.submittedAt) >= Date.parse(filter.from)) &&
        (!filter.to || Date.parse(entry.submittedAt) <= Date.parse(filter.to)))
      .sort((left, right) => right.submittedAt.localeCompare(left.submittedAt))
    // 同一远端任务仅计一次；未知费用不能算成零，金额字段没有币种信息，不能混合折算。
    const unique = [...new Map(entries.map((entry) => [`${entry.accountId}/${entry.taskId}`, entry])).values()]
    const known = unique.flatMap((entry) => entry.consumption?.points != null && !entry.consumption.conflictingFields.includes('points') ? [entry.consumption.points] : [])
    return { entries: unique, knownPoints: known.length ? sumDecimals(known) : null,
      knownCount: known.length, unknownCount: unique.length - known.length }
  }

  async refreshConsumption(id: string): Promise<void> {
    if (this.stopped || this.snapshotPaused) throw new Error('应用正在退出或导出，请稍后补查费用')
    if (this.refreshingConsumption.has(id)) throw new Error('正在补查该任务费用')
    const original = this.findJob(id)
    if (!original || !/^\d{8,30}$/.test(original.preview.taskId) ||
      original.preview.remoteStatus !== 'success') throw new Error('仅可补查生成成功的任务费用')
    if (!this.gateway.queryConsumption) throw new Error('当前服务未接入费用查询')
    this.refreshingConsumption.add(id)
    try {
      const consumption = taskConsumptionSchema.parse(await this.gateway.queryConsumption(original.preview.taskId,
        this.context.credential(original.preview.accountId)))
      if (this.stopped || this.snapshotPaused) throw new Error('费用保存已停止，请稍后重试')
      const job = this.findJob(id)
      if (!job || job.preview.remoteStatus !== 'success' || job.preview.taskId !== original.preview.taskId || job.preview.accountId !== original.preview.accountId) throw new Error('任务记录已变化，请刷新后重试')
      // 只补费用，不恢复监听、修改终态、下载输出或触发付费提交。
      job.preview.consumption = mergeTaskConsumption(job.preview.consumption, consumption)
      this.publish(job)
    } finally { this.refreshingConsumption.delete(id) }
  }

  private continuitySource(job: GenerationRecord, jobs: GenerationRecord[]): string | undefined {
    if (job.draft.shotContinuity !== 'continuous') return undefined
    // 按任务提交时的引用快照匹配，历史记录不使用当前草稿或项目列表顺序猜前序。
    const sources = jobs.filter((source) => source.id !== job.id && source.preview.projectId === job.preview.projectId &&
      source.preview.continuityReference?.status === 'ready' && job.references.some((reference) =>
        reference.kind === 'video' && job.draft.prompt.includes(reference.label) && reference.assetId === source.preview.continuityReference?.videoAssetId))
    return sources.length === 1 ? sources[0]!.id : undefined
  }

  reservationCount(accountId: string): number {
    return this.repository.list().filter((job) => job.phase !== 'waiting' && job.preview.accountId === accountId && !terminal(job.preview) && !job.preview.localReservationReleasedAt).length
  }
  private capacityBlock(accountId: string, capacity: { limit: number; occupied: number; externalReservations?: number }, replacements: Set<string>, currentId?: string): string | null {
    const reserved = this.repository.list().filter((job) => job.phase !== 'waiting' && job.id !== currentId && job.preview.accountId === accountId &&
      !terminal(job.preview) && !job.preview.localReservationReleasedAt && !replacements.has(job.id))
    if (capacity.limit <= 0) return '远端同步的并发上限为 0，请核对该 Key 的并发权限'
    if (capacity.occupied >= capacity.limit) return `远端容量已满：当前任务 ${capacity.occupied}，并发上限 ${capacity.limit}`
    const externalReservations = capacity.externalReservations ?? 0
    if (reserved.length + externalReservations < capacity.limit) return null
    // 未确认结束的任务不能因账号队列为空就直接丢掉；提示具体占位，避免误报远端已满。
    const pending = reserved.map((job) => `${job.preview.taskId || job.id}${job.preview.cancelState === 'requested' ? '（取消已受理，终态待确认）' : '（未确认结束）'}`).join('、')
    if (externalReservations === 0) return `远端当前任务 ${capacity.occupied}/${capacity.limit}，但本地有 ${reserved.length} 笔未结束占位：${pending}。请刷新任务核对终态；同草稿重新生成须确认旧任务及重复计费风险`
    return `远端当前任务 ${capacity.occupied}/${capacity.limit}，本地占位已满：视频 ${reserved.length} 笔，声音/图片 ${externalReservations} 笔。${pending ? `视频占位：${pending}。` : ''}请刷新任务核对终态；同草稿重新生成须确认旧任务及重复计费风险`
  }
  hasStorageActivity(): boolean {
    return this.hasPending() || this.hasLocalStorageActivity()
  }
  hasCloseActivity(): boolean {
    // 已有远端 ID 的 RH 视频即使监听断开，也要在退出前尝试取消。
    return this.hasLocalStorageActivity() || this.repository.list().some(({ preview }) =>
      Boolean(preview.localQueue && !preview.localQueue.paused) ||
      (preview.provider !== 'comfyui' && Boolean(preview.taskId) && !terminal(preview) && preview.cancelState !== 'requested') ||
      !terminal(preview) && ['queued', 'running'].includes(preview.remoteStatus) &&
      preview.connection !== 'disconnected' && !['requested', 'uncertain'].includes(preview.cancelState))
  }
  hasLocalStorageActivity(): boolean {
    return this.checking.size > 0 || this.busyAccounts.size > 0 || this.busyDrafts.size > 0 ||
      this.schedulingAccounts.size > 0 || this.schedulingDrafts.size > 0 || this.refreshingResults.size > 0 || this.refreshingConsumption.size > 0 || this.archiving.size > 0 || this.preparingContinuity.size > 0
  }
  pauseForSnapshot(): () => void {
    if (this.hasLocalStorageActivity()) throw new Error('视频正在提交、下载或处理文件，请完成后再导出')
    this.snapshotPaused = true
    return () => {
      this.snapshotPaused = false
      const events = [...this.snapshotEvents.values()]
      this.snapshotEvents.clear()
      for (const event of events) this.emit(this.onPreview(event))
      for (const job of this.repository.list()) {
        this.archiveFinal(job)
        this.prepareContinuity(job)
      }
    }
  }
  assertAccountEditable(accountId: string, _keyOnly: boolean): void {
    const pending = this.repository.list().filter(({ preview }) => preview.accountId === accountId && !terminal(preview))
    if (!pending.length) return
    // 平台已受理的 RH 取消不再阻止账号启停或编辑；手动释放占位仍不等于取消。
    const blocking = pending.filter(({ phase, preview }) => !(phase === 'accepted' &&
      preview.provider !== 'comfyui' && preview.taskId && preview.cancelState === 'requested'))
    if (blocking.length) {
      const task = blocking[0]
      throw new Error(`该账号仍有 ${blocking.length} 条未完成或受理待核对的视频任务（如 ${task.preview.taskId || task.id}），暂不能修改账号配置`)
    }
  }

  hasPending(projectId?: string, draftId?: string, accountId?: string, workflowConfigId?: string): boolean {
    return this.repository.list().some((job) => !terminal(job.preview) && !(job.phase === 'accepted' && job.preview.provider !== 'comfyui' && job.preview.taskId && job.preview.cancelState === 'requested') &&
      (!projectId || job.preview.projectId === projectId) && (!draftId || job.preview.draftId === draftId) &&
      (!accountId || job.preview.accountId === accountId) && (!workflowConfigId || job.preview.workflowConfigId === workflowConfigId))
  }

  private confirmedReplacements(input: ScheduleGeneration): Set<string> {
    const ids = new Set(input.replacement?.taskIds ?? [])
    const jobs = this.repository.list()
    for (const id of ids) {
      const job = jobs.find((item) => item.id === id)
      if (!job || id === input.requestId || job.preview.projectId !== input.projectId || job.preview.draftId !== input.draftId ||
        !job.preview.taskId || !['accepted', 'uncertain'].includes(job.phase)) {
        throw new Error('重新生成确认与原任务不匹配，请刷新任务后重新确认')
      }
    }
    // 已解除占位或逐笔确认的旧任务可跳过；没有远端 ID 的受理不明请求仍禁止重提。
    if (jobs.some((job) => !terminal(job.preview) && !job.preview.localReservationReleasedAt && job.preview.projectId === input.projectId &&
      job.preview.draftId === input.draftId && !ids.has(job.id))) {
      throw new Error('该草稿已有未完成或受理不明的任务，请刷新后确认是否重新生成')
    }
    return ids
  }

  private publish(job: GenerationRecord): void {
    job.preview.continuitySourceJobId = job.draft.shotContinuity === 'continuous' ? this.continuitySource(job, this.repository.list()) : undefined
    this.repository.save(job)
    const { sampling: _sampling, draft: _draft, final: _final, ...state } = job.preview
    this.emit({ type: 'state', state })
  }

  private releaseAcceptedCancellation(job: GenerationRecord): boolean {
    if (!job.preview.taskId || job.preview.cancelState !== 'requested' || job.preview.localReservationReleasedAt) return false
    // 平台受理取消即解除本地预留；不伪造远端终态，实际容量仍在下次提交前查询。
    job.preview.localReservationReleasedAt = job.preview.cancelRequestedAt ?? new Date().toISOString()
    return true
  }

  onPreview(event: PreviewEvent): PreviewEvent {
    const id = event.type === 'state' ? event.state.id : event.id
    // 快照复制期间不覆盖采样文件；每个任务仅保留各类最新事件，避免持续采样占满内存。
    if (this.snapshotPaused) {
      this.snapshotEvents.set(`${id}/${event.type === 'state' ? 'state' : event.kind}`, event)
      return event
    }
    const job = this.findJob(id)
    if (!job) return event
    if (event.type === 'state') job.preview = { ...job.preview, ...event.state,
      consumption: event.state.consumption ? mergeTaskConsumption(job.preview.consumption, event.state.consumption) : job.preview.consumption,
      segmentAssets: job.preview.segmentAssets,
      finalArchive: job.preview.finalArchive,
      continuityReference: job.preview.continuityReference,
      localReservationReleasedAt: job.preview.localReservationReleasedAt,
      ...(job.preview.manualCancellationConfirmedAt ? { manualCancellationConfirmedAt: job.preview.manualCancellationConfirmedAt } : {}) }
    // 采样媒体由持久化适配器归档到受管文件，任务快照保留索引和最近步数。
    else {
      job.preview[event.kind] = event.media
      if (event.kind === 'final' && job.preview.draft?.source === event.media.source) job.preview.draft = null
    }
    const released = this.releaseAcceptedCancellation(job)
    if (event.type === 'state' && (released || terminal(job.preview)) && this.waiting(job.preview.accountId).length) this.wakeQueue()
    try { this.repository.save(job) }
    catch (error) {
      if (event.type !== 'media' || event.kind !== 'sampling') throw error
      const { sampling: _sampling, draft: _draft, final: _final, ...state } = job.preview
      this.emit({ type: 'state', state: { ...state, notice: '采样归档失败，请检查磁盘空间和目录权限；当前画面仅在本次会话保留' } })
    }
    this.archiveFinal(job)
    this.stopAfterFinalDownload(job)
    this.prepareContinuity(job)
    if (event.type === 'state') {
      const { sampling: _sampling, draft: _draft, final: _final, ...state } = job.preview
      return { type: 'state', state }
    }
    return event
  }

  private stopAfterFinalDownload(job: GenerationRecord): void {
    const preview = job.preview
    // 只有 RH 的显式标记工作流，且完整归档已落库，才允许提前取消；失败或不明不自动重试。
    const director = job.draft.director
    if (director?.mode === 'motion' || director?.mode === 'motionTail') {
      const required = preview.capabilities.partCount ?? (director.mode === 'motionTail' ? 1 : 0)
      if (Object.keys(preview.segmentAssets ?? {}).length < required) return
    }
    if ((director?.mode === 'head' || director?.mode === 'tail' || director?.mode === 'bridge') &&
      !preview.segmentAssets?.[director.secondPass === false ? '新增段一采' : '新增段二采']) return
    if (job.draft.director?.mode === 'long' &&
      Object.keys(preview.segmentAssets ?? {}).length < 2 + (job.draft.director.segments?.length ?? 0)) return
    if (this.stopped || this.snapshotPaused || preview.provider === 'comfyui' || !preview.capabilities.stopAfterFinalDownload
      || terminal(preview) || preview.cancelState !== 'none' || preview.finalArchive?.status !== 'ready'
      || !preview.finalArchive.assetId || preview.finalArchive.source !== preview.final?.source) return
    try {
      const session = this.previews.get(job.id)
      if (terminal(session.snapshot()) || session.snapshot().cancelState !== 'none') return
      void session.cancel().catch(() => { /* 原监听保存取消拒绝或结果不明，继续核对远端状态。 */ })
    } catch { /* 监听尚未恢复时，由后续状态事件再次检查，不另建取消连接。 */ }
  }

  // 分段和合片各自归档。按任务快照选画质，旧任务即使返回两份也只下载其中一份。
  private archiveSegments(job: GenerationRecord, retryLabel?: string): void {
    const director = job.draft.director
    const archive = this.finalArchive
    if (!director || director.mode === 'single' || !archive || this.stopped || this.snapshotPaused) return
    const motionParts = (director.mode === 'motion' || director.mode === 'motionTail') && job.preview.capabilities.partCount
    const scripts = directorPrompts(job.draft)
    const prompts = motionParts ? Array.from({ length: motionParts }, (_, i) => scripts[i] ?? job.draft.prompt) : scripts
    const outputs = [job.preview.draft, ...(job.preview.resultVideos ?? [])]
    for (const [index, prompt] of prompts.entries()) {
      const name = motionParts || director.mode === 'long' ? String.fromCharCode(65 + index) + ' 段' : '新增段'
      const label = name + (director.secondPass === false ? '一采' : '二采')
      if (retryLabel && retryLabel !== label) continue
      const key = job.id + '/' + label
      if (job.preview.segmentAssets?.[label] || this.archiving.has(key) || this.archiveTimers.has(key)) continue
      const media = outputs.find((item) => item?.outputLabel === label)
      if (!media || media.mime !== 'video/mp4' || !/^https?:/.test(media.source)) continue
      const controller = new AbortController()
      this.archiving.set(key, controller)
      void archive.save({ jobId: job.id, projectId: job.preview.projectId, draftId: job.preview.draftId,
        title: label + ' · ' + job.draft.title, prompt, source: media.source,
        submittedAt: job.preview.submittedAt ?? job.createdAt }, controller.signal).then((assetId) => {
        if (this.stopped) return
        const latest = this.findJob(job.id)
        if (!latest) return
        latest.preview.segmentAssets = { ...latest.preview.segmentAssets, [label]: assetId }
        this.publish(latest)
        this.stopAfterFinalDownload(latest)
      }).catch(() => {
        if (this.stopped) return
        const latest = this.findJob(job.id)
        if (retryLabel && latest) {
          const { sampling: _sampling, draft: _draft, final: _final, ...state } = latest.preview
          this.emit({ type: 'state', state: { ...state, notice: label + '归档失败，请刷新任务结果重试' } })
          return
        }
        this.archiveTimers.set(key, setTimeout(() => {
          this.archiveTimers.delete(key)
          const current = this.findJob(job.id)
          if (current) this.archiveSegments(current, label)
        }, 5000))
      }).finally(() => this.archiving.delete(key))
    }
  }

  private archiveFinal(job: GenerationRecord): void {
    this.archiveSegments(job)
    const media = job.preview.final
    if (this.stopped || this.snapshotPaused || !this.finalArchive || !media || media.mime !== 'video/mp4' || !/^https?:/.test(media.source) || this.archiving.has(job.id) || this.archiveTimers.has(job.id)) return
    const previous = job.preview.finalArchive
    if (previous?.source === media.source && (previous.status === 'ready' || previous.attempts >= 3)) return
    const controller = new AbortController()
    this.archiving.set(job.id, controller)
    const attempts = previous?.source === media.source ? previous.attempts + 1 : 1
    job.preview.finalArchive = { status: 'downloading', source: media.source, attempts }
    try { this.publish(job) }
    catch {
      this.archiving.delete(job.id)
      const { sampling: _sampling, draft: _draft, final: _final, ...state } = job.preview
      this.emit({ type: 'state', state: { ...state, finalArchive: { status: 'failed', source: media.source, attempts,
        error: '无法保存归档状态，请检查磁盘空间和数据库权限后重试' } } })
      return
    }
    void this.finalArchive.save({ jobId: job.id, projectId: job.preview.projectId, draftId: job.preview.draftId,
      title: job.draft.title, prompt: job.draft.prompt, source: media.source, submittedAt: job.preview.submittedAt ?? job.createdAt }, controller.signal).then((assetId) => {
      if (this.stopped) return
      const current = this.findJob(job.id)
      if (!current) return
      current.preview.finalArchive = { status: 'ready', source: media.source, attempts, assetId }
      this.publish(current)
      this.stopAfterFinalDownload(current)
      this.prepareContinuity(current)
    }).catch(() => {
      if (this.stopped) return
      const current = this.findJob(job.id)
      if (!current) return
      current.preview.finalArchive = { status: 'failed', source: media.source, attempts,
        error: '成片本地归档失败，请检查网络、磁盘空间和目录权限；可重试归档，不会重新生成或扣费' }
      this.publish(current)
      if (attempts < 3) this.archiveTimers.set(job.id, setTimeout(() => {
        this.archiveTimers.delete(job.id)
        const latest = this.findJob(job.id)
        if (latest) this.archiveFinal(latest)
      }, attempts === 1 ? 5000 : 30000))
    }).finally(() => {
      this.archiving.delete(job.id)
      if (this.stopped) return
      const latest = this.findJob(job.id)
      if (latest?.preview.final && latest.preview.final.source !== media.source) this.archiveFinal(latest)
    }).catch(() => {
      if (this.stopped) return
      const { sampling: _sampling, draft: _draft, final: _final, ...state } = job.preview
      this.emit({ type: 'state', state: { ...state, finalArchive: { status: 'failed', source: media.source, attempts,
        error: '归档状态保存失败，请检查磁盘空间和数据库权限后重试' } } })
    })
  }

  private prepareContinuity(job: GenerationRecord, authorize: () => void = () => undefined): void {
    const archive = job.preview.finalArchive
    if (this.stopped || this.snapshotPaused || (!job.continuityRequest && job.draft.nextTransition !== 'continuous') || job.preview.remoteStatus !== 'success' ||
      archive?.status !== 'ready' || !archive.assetId || archive.source !== job.preview.final?.source || this.preparingContinuity.has(job.id)) return
    if (job.preview.continuityReference?.sourceAssetId === archive.assetId) return
    const assetId = archive.assetId
    const controller = new AbortController()
    this.preparingContinuity.set(job.id, controller)
    // 衍生素材是独立本地步骤；失败不能改变远端成功状态或重新提交付费任务。
    const operation = (async () => {
      try {
        job.preview.continuityReference = { status: 'processing', sourceAssetId: assetId }
        this.publish(job)
        if (!this.finalArchive?.prepareContinuity) throw new Error('尾段处理服务未配置')
        const result = await this.finalArchive.prepareContinuity({ jobId: job.id, projectId: job.preview.projectId,
          draftId: job.preview.draftId, title: job.draft.title, assetId, seconds: job.continuityRequest?.tailSeconds ?? job.draft.continuityTailSeconds ?? 1 }, controller.signal, authorize)
        authorize()
        const current = this.findJob(job.id)
        if (this.stopped || !current || current.preview.finalArchive?.assetId !== assetId || current.preview.final?.source !== archive.source) return
        current.preview.continuityReference = { status: 'ready', sourceAssetId: assetId, ...result }
        this.publish(current)
      } catch {
        if (this.stopped) return
        const current = this.findJob(job.id)
        if (!current || current.preview.finalArchive?.assetId !== assetId) return
        current.preview.continuityReference = { status: 'failed', sourceAssetId: assetId,
          error: '衔接素材未完成，请检查内置媒体引擎、素材与磁盘后重试；不会重新生成或扣费' }
        this.publish(current)
      } finally {
        this.preparingContinuity.delete(job.id)
        if (!this.stopped) {
          const latest = this.findJob(job.id)
          if (latest?.preview.finalArchive?.assetId !== assetId && latest) this.prepareContinuity(latest)
        }
      }
    })().catch(() => undefined)
    this.continuityOperations.set(job.id, operation)
    void operation.then(() => {
      if (this.continuityOperations.get(job.id) === operation) this.continuityOperations.delete(job.id)
    })
  }

  async prepareContinuityReference(input: { projectId: string; draftId: string; jobId: string; sourceAssetId: string; tailSeconds: number }, authorize: () => void = () => undefined) {
    authorize()
    if (this.stopped) throw new Error('应用正在退出')
    if (!this.finalArchive?.prepareContinuity) throw new Error('尾段处理服务未配置')
    if (!Number.isInteger(input.tailSeconds) || input.tailSeconds < 1 || input.tailSeconds > 5) throw new Error('尾段时长须为 1–5 秒')
    const job = this.findJob(input.jobId)
    const archive = job?.preview.finalArchive
    if (!job || job.preview.projectId !== input.projectId || job.preview.draftId !== input.draftId ||
      job.preview.remoteStatus !== 'success' || archive?.status !== 'ready' || archive.assetId !== input.sourceAssetId ||
      archive.source !== job.preview.final?.source) throw new Error('前序任务与已归档成片不匹配')
    const seconds = job.continuityRequest?.tailSeconds ?? job.draft.continuityTailSeconds ?? 1
    if (this.preparingContinuity.has(job.id)) throw new Error('该任务正在处理衔接素材，请稍后查询状态')
    // 本地补做配置独立于历史生成快照；不能为补尾段篡改原提示词或付费参数。
    if (seconds !== input.tailSeconds || job.preview.continuityReference?.status !== 'ready') job.preview.continuityReference = undefined
    job.continuityRequest = { tailSeconds: input.tailSeconds }
    this.publish(job)
    this.prepareContinuity(job, authorize)
    await this.continuityOperations.get(job.id)
    authorize()
    return this.continuityReferences(input.projectId).find((item) => item.jobId === job.id)
  }

  continuityReferences(projectId: string) {
    return this.repository.list().filter((job) => job.preview.projectId === projectId && (job.continuityRequest || job.draft.nextTransition === 'continuous' || job.preview.remoteStatus === 'success'))
      .map((job) => ({ jobId: job.id, draftId: job.preview.draftId, title: job.draft.title,
        nextTransition: job.draft.nextTransition ?? 'cut', sourceAssetId: job.preview.finalArchive?.assetId ?? null,
        tailSeconds: job.continuityRequest?.tailSeconds ?? job.draft.continuityTailSeconds ?? 1, reference: job.preview.continuityReference ?? null }))
  }

  confirmCancellation(input: { id: string; expectedTaskId: string; confirmed: true }): PreviewSnapshot {
    if (this.stopped) throw new Error('应用正在退出')
    const job = this.findJob(input.id)
    if (!input.confirmed || !job?.preview.taskId || job.preview.taskId !== input.expectedTaskId ||
      !['accepted', 'uncertain'].includes(job.phase) || terminal(job.preview)) throw new Error('任务状态已变化，请刷新后核对')
    if (job.preview.remoteStatus !== 'unknown' && job.preview.cancelState !== 'requested' && job.preview.connection !== 'disconnected') {
      throw new Error('只能人工确认待核对任务，运行中的任务请先请求取消')
    }
    // 人工确认不是平台回执：单独留痕，不改写最后观测到的远端状态，也不承诺退款。
    if (this.previews.list().some((task) => task.id === job.id)) this.previews.disconnect(job.id)
    const now = new Date().toISOString()
    job.preview = { ...job.preview, manualCancellationConfirmedAt: now, localReservationReleasedAt: job.preview.localReservationReleasedAt ?? now,
      connection: 'completed', stage: '用户已核实远端取消', notice: '人工确认已取消，非平台终态回执；不代表退款' }
    this.publish(job)
    return job.preview
  }

  releaseReservation(input: { id: string; expectedTaskId: string; confirmed: true }): PreviewSnapshot {
    if (this.stopped) throw new Error('应用正在退出')
    const job = this.findJob(input.id)
    if (!input.confirmed || !job?.preview.taskId || job.preview.taskId !== input.expectedTaskId ||
      !['accepted', 'uncertain'].includes(job.phase) || terminal(job.preview)) throw new Error('任务状态已变化，请刷新后核对；无远端 ID 的受理不明任务不能解除占位')
    if (job.preview.localReservationReleasedAt) return job.preview
    if (job.preview.remoteStatus !== 'unknown' && job.preview.cancelState !== 'requested' && job.preview.connection !== 'disconnected') {
      throw new Error('仅允许对状态待确认、取消已受理或监听断开的任务手动解除本地占位')
    }
    // 只解除本地容量预留；保留远端状态、监听和删除保护，提交仍检查平台实际容量。
    job.preview.localReservationReleasedAt = new Date().toISOString()
    this.publish(job)
    return job.preview
  }

  retryFinalArchive(id: string): void {
    if (this.stopped) throw new Error('应用正在退出')
    const job = this.findJob(id)
    if (!job?.preview.final) throw new Error('该任务尚无最终成片')
    if (job.preview.finalArchive?.status === 'ready') {
      if (job.preview.continuityReference?.status !== 'ready' && !this.preparingContinuity.has(id)) {
        job.preview.continuityReference = undefined
        this.prepareContinuity(job)
      }
      return
    }
    if (this.archiving.has(id)) return
    const timer = this.archiveTimers.get(id)
    if (timer) clearTimeout(timer)
    this.archiveTimers.delete(id)
    job.preview.finalArchive = undefined
    this.archiveFinal(job)
  }

  restore(): void {
    for (const job of this.repository.list()) {
      if (job.phase === 'waiting') {
        // 上次会话的付费授权不触发开机自动提交。
        if (job.preview.localQueue) this.updateWaiting(job, true, job.videoAudit ? '视频授权已结束，请取消等待并重新授权' : '')
        continue
      }
      job.preview.requestedDuration ??= plannedVideoSeconds(job.draft)
      if (this.releaseAcceptedCancellation(job)) this.publish(job)
      if (job.preview.provider !== 'comfyui' && job.preview.cancelState === 'requested') {
        job.preview = { ...job.preview, connection: 'completed', stage: '已取消', notice: '平台已接受取消请求，不再自动核实；不保证退款' }
        this.publish(job)
      }
      if (job.preview.finalArchive?.status !== 'ready') job.preview.finalArchive = undefined
      if (job.preview.continuityReference?.status === 'processing') job.preview.continuityReference = undefined
      this.archiveFinal(job)
      this.prepareContinuity(job)
      if (job.preview.remoteStatus === 'cancelled' || job.preview.manualCancellationConfirmedAt || job.preview.provider !== 'comfyui' && job.preview.cancelState === 'requested') continue
      if (terminal(job.preview)) {
        // 历史任务只重新查询结果和耗时；使用原角色快照，不以当前线上图猜历史节点。
        if (job.preview.taskId && (!job.preview.final || job.preview.executionSeconds === undefined)) this.listen(job)
        continue
      }
      if (job.phase === 'preparing') {
        job.phase = 'rejected'
        job.preview = { ...job.preview, remoteStatus: 'failed', connection: 'completed', stage: '上传阶段被中断，尚未提交生成' }
        this.publish(job)
      } else if (job.preview.taskId) {
        this.listen(job)
      } else {
        job.phase = 'uncertain'
        job.preview = { ...job.preview, connection: 'disconnected', stage: '提交受理待核对', notice: '应用在提交期间退出，不能确认是否扣费；请到原生成服务核对，禁止自动重提或切换来源' }
        this.publish(job)
      }
    }
  }

  private listen(job: GenerationRecord, credential?: string): void {
    try {
      this.previews.restore(job.preview, credential ?? this.context.credential(job.preview.accountId), job.previewDefinition ?? undefined)
    } catch {
      job.preview = { ...job.preview, connection: 'disconnected', notice: '任务已保存，监听未恢复；请检查原账号配置后刷新任务列表，不要重新生成' }
      this.publish(job)
    }
  }

  resume(): void {
    const active = new Set(this.previews.list().map((task) => task.id))
    for (const job of this.repository.list()) if (job.preview.taskId && !terminal(job.preview) && !active.has(job.id)) this.listen(job)
  }

  async refreshResults(id: string, workflowUnchangedConfirmed: boolean): Promise<PreviewSnapshot> {
    if (this.stopped) throw new Error('应用正在退出，不能重新获取结果')
    if (this.refreshingResults.has(id)) throw new Error('正在重新获取该任务结果，请稍候')
    const original = this.findJob(id)
    if (!original?.preview.taskId || !terminal(original.preview)) throw new Error('只能重新获取已有终态任务的结果')
    this.refreshingResults.add(id)
    try {
      const credential = this.context.credential(original.preview.accountId)
      // 仅在用户确认线上工作流未变更时重建历史角色；不修改原任务或调用 create。
      const definition = workflowUnchangedConfirmed && original.preview.provider !== 'comfyui'
        ? await this.gateway.inspectPreview(original.preview.workflowId, credential) : original.previewDefinition
      if (this.stopped) throw new Error('应用正在退出，结果获取已停止')
      const job = this.findJob(id)
      if (!job || job.preview.taskId !== original.preview.taskId || !terminal(job.preview)) throw new Error('任务记录已变化，请重新载入')
      if (workflowUnchangedConfirmed && original.preview.provider !== 'comfyui') {
        job.previewDefinition = definition
        job.previewDefinitionRecoveredAt = new Date().toISOString()
      }
      job.preview = { ...job.preview, requestedDuration: plannedVideoSeconds(job.draft), connection: 'connecting', stage: '正在重新获取平台结果', notice: '' }
      this.publish(job)
      if (this.previews.list().some((task) => task.id === id)) this.previews.disconnect(id)
      this.previews.restore(job.preview, credential, job.previewDefinition ?? undefined)
      return this.previews.get(id).snapshot()
    } finally { this.refreshingResults.delete(id) }
  }

  private waiting(accountId: string) {
    return this.repository.list().filter((job) => job.phase === 'waiting' && job.preview.accountId === accountId && job.preview.localQueue)
      .sort((a, b) => a.preview.localQueue!.order - b.preview.localQueue!.order)
  }

  private enqueue(job: GenerationRecord, input: SubmitGeneration) {
    const queue = this.waiting(job.preview.accountId)
    job.phase = 'waiting'
    job.queuedInput = input
    job.preview.localQueue = { order: (queue[queue.length - 1]?.preview.localQueue?.order ?? 0) + 1, paused: false }
    this.updateWaiting(job, this.exiting)
    this.wakeQueue()
    return job.preview
  }

  private updateWaiting(job: GenerationRecord, paused: boolean, notice = '') {
    job.preview.localQueue!.paused = paused
    job.preview.stage = paused ? '本地排队已暂停' : job.preview.provider === 'comfyui' ? '本地排队中，等待提交到 ComfyUI' : '本地排队中，等待 RunningHub 空位'
    job.preview.connection = 'disconnected'
    job.preview.notice = notice
    this.publish(job)
  }

  controlQueue({ id, action }: QueueCommand): void {
    if (this.stopped || this.exiting || this.snapshotPaused) throw new Error('正在退出或导出，不能调整队列')
    const job = this.findJob(id)
    const state = job?.preview.localQueue
    if (!job || job.phase !== 'waiting' || !state) throw new Error('任务已离开本地队列，请刷新后核对')
    if (action === 'cancel') {
      this.videoChecks.delete(job.id)
      job.phase = 'rejected'
      delete job.queuedInput
      job.preview = { ...job.preview, localQueue: undefined, remoteStatus: 'cancelled', connection: 'completed', stage: '已取消本地等待，未提交生成', notice: '' }
      this.publish(job)
      return
    }
    if (action === 'resume') this.checkVideoGrant(job)
    const queue = this.waiting(job.preview.accountId)
    if (action === 'first') state.order = queue[0].preview.localQueue!.order - 1
    if (action === 'last') state.order = queue[queue.length - 1].preview.localQueue!.order + 1
    this.updateWaiting(job, action === 'pause' || (action !== 'resume' && state.paused))
    this.wakeQueue()
  }

  private wakeQueue(delay = 250) {
    if (this.stopped || this.exiting) return
    clearTimeout(this.queueTimer)
    this.queueTimer = setTimeout(() => {
      if (this.stopped || this.exiting) return
      if (this.snapshotPaused) { this.wakeQueue(10000); return }
      const accounts = new Set(this.repository.list().filter((job) => job.phase === 'waiting' && !job.preview.localQueue?.paused)
        .map((job) => job.preview.accountId))
      if (!accounts.size) return
      this.wakeQueue(10000)
      for (const id of accounts) void this.dispatchNext(id).catch(() => {
        // 数据库异常时不绕过落库保护，保留上次持久化的状态。
        console.error('视频本地队列处理失败，请核对任务记录')
      })
    }, delay)
    this.queueTimer.unref()
  }

  private async dispatchNext(accountId: string) {
    if (this.checking.has(accountId) || this.busyAccounts.has(accountId) || this.schedulingAccounts.has(accountId)) return
    this.checking.add(accountId)
    try {
      const capacity = await this.context.capacity(accountId).catch(() => null)
      if (this.stopped || this.exiting || this.snapshotPaused || this.busyAccounts.has(accountId) || this.schedulingAccounts.has(accountId)) return
      // 查询期间允许暂停、撤销和插队，领取前重新读取队首。
      const job = this.waiting(accountId).find((item) => !item.preview.localQueue?.paused)
      if (!job || !job.queuedInput) return
      try { this.checkVideoGrant(job) } catch {
        this.videoChecks.delete(job.id)
        this.updateWaiting(job, true, '视频提交授权已失效或工作流已变更，请取消等待并重新授权')
        return
      }
      const input = job.queuedInput
      if (!capacity || capacity.limit <= 0) {
        this.updateWaiting(job, true, '无法确认账号并发权限，请检查账号后手动继续')
        return
      }
      if (this.capacityBlock(accountId, capacity, new Set(input.replacement?.taskIds ?? []), job.id)) return
      this.busyAccounts.add(accountId)
      this.busyDrafts.add(input.draftId)
      try {
        job.phase = 'preparing'
        job.preview = { ...job.preview, localQueue: undefined, connection: 'connecting', stage: '正在校验排队任务', notice: '' }
        this.publish(job)
        // 仅解析保存过的素材，绝不把后来绑定的文件带入已确认的付费请求。
        const current = this.context.references(input.draftId, input.projectId)
        const media = job.references.map((reference) => {
          const item = current.find(({ reference: ref }) => ref.assetId === reference.assetId && ref.kind === reference.kind)
          if (!item) throw new Error('排队时的参考素材已解除绑定或不可用，请重新确认生成')
          return { reference, path: item.path }
        })
        await this.execute(job, input, media)
      } catch (error) {
        if (job.phase !== 'preparing') throw error
        this.fail(job, error)
      } finally {
        if (!job.preview.localQueue) this.videoChecks.delete(job.id)
        this.busyAccounts.delete(accountId)
        this.busyDrafts.delete(input.draftId)
        this.wakeQueue()
      }
    } finally { this.checking.delete(accountId) }
  }

  async schedule(input: ScheduleGeneration): Promise<PreviewSnapshot> {
    input = scheduleGenerationSchema.parse(input)
    if (this.stopped || this.exiting) throw new Error('应用正在退出，不能提交')
    const existing = this.findJob(input.requestId)
    if (existing) {
      if (existing.preview.projectId !== input.projectId || existing.preview.draftId !== input.draftId) throw new Error('提交标识与原任务不一致')
      return existing.preview
    }
    if (this.schedulingDrafts.has(input.draftId) || this.busyDrafts.has(input.draftId)) throw new Error('该草稿已有准备中或未完成的提交，请稍候')
    const replacements = this.confirmedReplacements(input)
    this.schedulingDrafts.add(input.draftId)
    try {
      const draft = await this.context.draft(input.projectId, input.draftId, input.expectedRevision)
      const target = this.context.resolveTarget?.(draft.resolution, input.target ?? draft.generationTarget, input.routingRevision) ?? input.target
      if (target?.kind === 'comfyui' || target?.kind === 'rh' && target.workflowConfigId) {
        const id = target.kind === 'comfyui' ? target.workflowId ?? target.sourceId : target.workflowConfigId!
        const workflow = this.context.workflow(id)
        if (input.confirmedAccountId && workflow.accountId !== input.confirmedAccountId) throw new Error('工作流所属账号已变化，请重新确认')
        return await this.submit({ ...input, workflowConfigId: id, expectedAccountId: workflow.accountId, expectedWorkflowId: workflow.workflowId })
      }
      const routes = this.context.routes?.() ?? []
      const blocked: string[] = []
      const waiting: typeof routes = []
      for (const route of routes) {
        if (this.stopped || this.exiting) throw new Error('应用正在退出，不能提交')
        if (this.busyAccounts.has(route.accountId) || this.schedulingAccounts.has(route.accountId) ||
          (input.queueWhenBusy && this.waiting(route.accountId).some((job) => !job.preview.localQueue?.paused))) {
          waiting.push(route)
          blocked.push('账号正在准备另一笔提交，请稍候')
          continue
        }
        // 容量探测期间先占住本地选择权，避免两个草稿同时选中同一个空位。
        this.schedulingAccounts.add(route.accountId)
        try {
          let capacity: { limit: number; occupied: number }
          try { capacity = await this.context.capacity(route.accountId) } catch {
            blocked.push('账号队列容量查询失败，未确认有无空位；余额同步成功不代表队列同步成功，请在账号池检查队列同步状态')
            continue
          }
          if (this.stopped || this.exiting) throw new Error('应用正在退出，不能提交')
          const reason = this.capacityBlock(route.accountId, capacity, replacements)
          if (reason) {
            if (capacity.limit > 0) waiting.push(route)
            blocked.push(reason)
            continue
          }
          // 一旦选定并进入提交流程就不换号；即使上传或受理失败也只返回原任务。
          return await this.submit({ ...input, workflowConfigId: route.configId, expectedAccountId: route.accountId, expectedWorkflowId: route.workflowId })
        } finally { this.schedulingAccounts.delete(route.accountId) }
      }
      if (input.queueWhenBusy && waiting.length) {
        const route = waiting.sort((a, b) => this.waiting(a.accountId).length - this.waiting(b.accountId).length)[0]
        return await this.prepareSubmission({ ...input, workflowConfigId: route.configId, expectedAccountId: route.accountId, expectedWorkflowId: route.workflowId }, true)
      }
      throw new Error(routes.length ? [...new Set(blocked)].join('\n') : '没有可调度的账号工作流，请为启用账号设置默认工作流')
    } finally { this.schedulingDrafts.delete(input.draftId) }
  }

  async submit(input: SubmitGeneration): Promise<PreviewSnapshot> {
    return this.prepareSubmission(input, false)
  }

  private async prepareSubmission(input: SubmitGeneration, waitForSlot: boolean,
    grant?: { audit: NonNullable<GenerationRecord['videoAudit']>; check: (assetIds: string[]) => void }): Promise<PreviewSnapshot> {
    input = submitGenerationSchema.parse(input)
    if (this.stopped || this.exiting) throw new Error('应用正在退出，不能提交')
    const existing = this.findJob(input.requestId)
    if (existing) {
      if (existing.preview.projectId !== input.projectId || existing.preview.draftId !== input.draftId || existing.preview.workflowConfigId !== input.workflowConfigId) throw new Error('提交标识与原任务不一致')
      return existing.preview
    }
    const workflow = this.context.workflow(input.workflowConfigId)
    if (workflow.accountId !== input.expectedAccountId || workflow.workflowId !== input.expectedWorkflowId) throw new Error('工作流归属或线上 ID 已变化，请重新选择并确认')
    const rh = workflow.provider !== 'comfyui'
    const defer = Boolean(grant) || rh && input.queueWhenBusy && (waitForSlot || this.busyAccounts.has(workflow.accountId) ||
      this.waiting(workflow.accountId).some((job) => !job.preview.localQueue?.paused))
    if (rh && !defer && this.busyAccounts.has(workflow.accountId)) throw new Error('该账号正在准备另一笔提交，请稍后再试')
    if (this.busyDrafts.has(input.draftId)) throw new Error('该草稿已有未完成的提交，请稍候')
    const replacements = this.confirmedReplacements(input)
    if (rh && !defer) this.busyAccounts.add(workflow.accountId)
    this.busyDrafts.add(input.draftId)
    let job: GenerationRecord | undefined
    try {
      const draft = structuredClone(await this.context.draft(input.projectId, input.draftId, input.expectedRevision))
      const prompts = directorPrompts(draft)
      for (const prompt of prompts) h3PromptSchema.parse(prompt)
      const media = this.context.references(input.draftId, input.projectId)
      const director = draft.director
      if (director) {
        if (director.mode === 'motionTail') throw new Error('动作尾接已下线，请新建人物迁移镜头')
        if (!rh || workflow.workflowId !== directorWorkflows[director.mode].workflowId ||
          input.target?.kind !== 'rh' || input.target.workflowConfigId !== input.workflowConfigId) {
          throw new Error('导演台工作流与当前镜头模式不匹配，请重新提交')
        }
        const inputCheck = directorInputSchema.safeParse({ director, prompt: draft.prompt, references: media.map((item) => item.reference) })
        if (!inputCheck.success) throw new Error(inputCheck.error.issues[0]?.message ?? '请检查原片与提示词')
      } else if (directorWorkflowIds.includes(workflow.workflowId)) {
        throw new Error('请在导演台使用此工作流')
      }
      const continuity = continuousShotInputSchema.safeParse({ ...draft, references: media.map((item) => item.reference) })
      if (!continuity.success) throw new Error(continuity.error.issues[0]?.message ?? '连续镜头视频引用不完整')
      for (const match of prompts.join('\n').matchAll(/<(Picture|Video|Audio) [1-9]\d*>/g)) {
        if (!media.some((item) => item.reference.label === match[0])) throw new Error(`未绑定素材：${match[0]}`)
      }
      if (!media.some((item) => item.reference.kind !== 'audio')) throw new Error('全能参考生成至少需要一张图片或一段视频')
      if (draft.instanceMode === 'auto') draft.instance = draft.duration <= 5 && media.filter((item) => item.reference.kind === 'image').length <= 3 ? 'default' : 'plus'
      if (this.exiting || this.stopped) throw new Error('应用正在退出，不能提交')
      const assetIds = media.map(({ reference }) => reference.assetId)
      if (grant) {
        grant.check(assetIds)
        if (this.snapshotPaused || this.findJob(input.requestId)) throw new Error('当前无法入队，请核对任务记录')
      }
      job = { id: input.requestId, phase: 'preparing', createdAt: new Date().toISOString(), draft,
        ...(grant ? { videoAudit: grant.audit } : {}),
        references: media.map((item) => item.reference), previewDefinition: null,
        ...(replacements.size ? { replacedTaskIds: [...replacements], regenerationConfirmedAt: new Date().toISOString() } : {}),
        preview: { id: input.requestId, taskId: '', workflowId: workflow.workflowId, workflowConfigId: input.workflowConfigId, accountId: workflow.accountId,
          provider: workflow.provider ?? 'runninghub', ...(workflow.sourceName ? { sourceName: workflow.sourceName } : {}),
          projectId: input.projectId, draftId: input.draftId, connection: 'connecting', remoteStatus: 'unknown', stage: '正在校验线上工作流与账号容量',
          requestedDuration: plannedVideoSeconds(draft),
          capabilities: { status: 'checking', sampling: null, draft: null, final: null, unclassifiedOutputs: 0 },
          step: 0, total: 0, samplingStep: 0, samplingTotal: 0, sampling: null, draft: null, final: null, notice: '', cancelState: 'none' } }
      if (grant) this.videoChecks.set(job.id, () => grant.check(assetIds))
      if (defer) return this.enqueue(job, input)
      // 在任何网络等待前落库；同草稿双击、跨窗口提交和重启不能丢掉占用记录。
      this.publish(job)
      const capacity = await this.context.capacity(workflow.accountId)
      // 手动重生成仅忽略已确认旧记录的本地预留，平台实际占用仍必须通过容量检查。
      const blocked = this.capacityBlock(workflow.accountId, capacity, replacements, job.id)
      if (blocked && rh && input.queueWhenBusy && capacity.limit > 0) return this.enqueue(job, input)
      if (blocked) throw new Error(blocked)
      return await this.execute(job, input, media)
    } catch (error) {
      if (!job || job.phase !== 'preparing') throw error
      return this.fail(job, error)
    } finally {
      if (rh && !defer) this.busyAccounts.delete(workflow.accountId)
      this.busyDrafts.delete(input.draftId)
    }
  }

  private async execute(job: GenerationRecord, input: SubmitGeneration, media: ReturnType<GenerationContext['references']>): Promise<PreviewSnapshot> {
    const draft = job.draft
    try {
      if (this.exiting || this.stopped) throw new Error('应用退出，未提交生成')
      const workflow = this.context.workflow(input.workflowConfigId)
      if (workflow.accountId !== input.expectedAccountId || workflow.workflowId !== input.expectedWorkflowId ||
        (workflow.provider ?? 'runninghub') !== job.preview.provider) throw new Error('工作流已变更，请重新确认')
      const credential = this.context.credential(workflow.accountId)
      const replacements = new Set(input.replacement?.taskIds ?? [])
      this.context.resolveTarget?.(draft.resolution, input.target ?? draft.generationTarget, input.routingRevision)
      if (draft.director?.mode === 'motion' && this.context.videoDuration) {
        const source = media.find(item => item.reference.label === '<Video 1>')
        if (!source) throw new Error('请先绑定动作源')
        const available = await this.context.videoDuration(source.path)
        const end = Math.round((draft.director.motionStart ?? 0) * 24) + Math.round(draft.duration * 24)
        if (end > Math.round(available * 24)) {
          throw new Error(`动作源只有 ${available.toFixed(2)} 秒，请缩短动作时长或提前起点`)
        }
      }
      const plan = await this.gateway.prepare(workflow.workflowId, credential, draft)
      job.previewDefinition = plan.previewDefinition
      const uploaded: { reference: typeof media[number]['reference']; filename: string }[] = []
      for (const item of media) {
        this.checkVideoGrant(job)
        if (this.stopped || this.exiting) throw new Error('应用退出，素材上传中断，未提交生成')
        job.preview.stage = `上传参考素材 ${uploaded.length + 1}/${media.length}`
        this.publish(job)
        uploaded.push({ reference: item.reference, filename: await plan.upload(item.path, item.reference.kind) })
      }
      if (this.stopped || this.exiting) throw new Error('应用退出，未提交生成')
      const latestCapacity = await this.context.capacity(workflow.accountId)
      const latestBlocked = this.capacityBlock(workflow.accountId, latestCapacity, replacements, job.id)
      if (latestBlocked && input.queueWhenBusy && workflow.provider !== 'comfyui' && latestCapacity.limit > 0) return this.enqueue(job, input)
      if (latestBlocked) throw new Error(`上传期间账号容量已变化，未发起生成：${latestBlocked}`)
      if (this.stopped || this.exiting) throw new Error('应用退出，未提交生成')
      this.context.resolveTarget?.(draft.resolution, input.target ?? draft.generationTarget, input.routingRevision)
      this.checkVideoGrant(job)
      delete job.queuedInput
      job.phase = 'submitting'
      job.preview.submittedAt = new Date().toISOString()
      job.preview.stage = workflow.provider === 'comfyui' ? '正在提交到指定 ComfyUI 队列，请勿重复操作' : '正在提交付费生成，请勿重复操作'
      this.publish(job)
      // create 只调用一次；超时、解析失败及断网均保留受理不明，不自动重试。
      const taskId = await plan.create(uploaded)
      job.phase = 'accepted'
      if (plan.outputWarning) job.preview.outputWarning = plan.outputWarning
      job.preview = { ...job.preview, taskId, remoteStatus: 'queued', stage: '平台已受理，正在启动监听' }
      this.publish(job)
      if (!this.stopped) this.listen(job, credential)
      return job.preview
    } catch (error) {
      return this.fail(job, error)
    }
  }

  private fail(job: GenerationRecord, error: unknown): PreviewSnapshot {
    // 已领取但尚未调用 create 的队列任务可在正常退出时安全退回，等待手动恢复。
    if (this.exiting && job.phase === 'preparing' && job.queuedInput) return this.enqueue(job, job.queuedInput)
    delete job.queuedInput
    const uncertain = job.phase === 'accepted' || job.phase === 'submitting' && !(error instanceof GenerationRejectedError)
    job.phase = uncertain ? 'uncertain' : 'rejected'
    job.preview = { ...job.preview, remoteStatus: uncertain ? 'unknown' : 'failed', connection: uncertain ? 'disconnected' : 'completed',
      stage: uncertain ? '提交受理待核对' : error instanceof GenerationRejectedError ? '平台明确拒绝创建任务' : '提交前失败，未发起生成', notice: uncertain
        ? `无法确认服务是否已受理，请到${job.preview.provider === 'comfyui' ? '指定 ComfyUI' : ' RunningHub'}核对；本任务不会自动重提或切换来源`
        : error instanceof Error ? error.message : '生成准备失败' }
    this.publish(job)
    return job.preview
  }

  async cancelRunningHubOnExit(): Promise<void> {
    this.exiting = true
    clearTimeout(this.queueTimer)
    for (const job of this.repository.list()) {
      if (job.phase === 'waiting' && job.preview.localQueue && !job.preview.localQueue.paused) this.updateWaiting(job, true)
    }
    const attempted = new Set<string>()
    const cancellations: Promise<void>[] = []
    const collect = () => {
      for (const job of this.repository.list()) {
        const task = job.preview
        if (task.provider === 'comfyui' || !task.taskId || terminal(task) || task.cancelState === 'requested' || attempted.has(job.id)) continue
        attempted.add(job.id)
        cancellations.push((async () => {
          try {
            this.listen(job)
            await this.previews.get(job.id).cancel()
          } catch {
            // 无法恢复监听时也要保存取消异常，不能把退出当作平台回执。
            const latest = this.findJob(job.id)
            if (!latest || terminal(latest.preview) || ['requested', 'rejected', 'uncertain'].includes(latest.preview.cancelState)) return
            latest.preview.cancelState = 'uncertain'
            latest.preview.notice = '退出时未能确认取消结果，请核对原账号任务'
            this.publish(latest)
          }
        })().catch(() => { console.error('无法保存退出取消结果') }))
      }
    }
    collect()
    // 等待在途 create 返回真实 ID；退出标志阻止准备阶段再发起付费请求。
    while (this.busyDrafts.size || this.schedulingDrafts.size || this.checking.size) {
      await new Promise<void>((resolve) => setTimeout(resolve, 150))
      collect()
    }
    await Promise.all(cancellations)
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.queueTimer)
    for (const timer of this.archiveTimers.values()) clearTimeout(timer)
    this.archiveTimers.clear()
    for (const controller of this.archiving.values()) controller.abort()
    for (const controller of this.preparingContinuity.values()) controller.abort()
  }
}
