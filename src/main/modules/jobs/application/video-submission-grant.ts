import { motionFramePlan } from '../../../../shared/director-plan'
import { directorWorkflowIds, directorWorkflows } from '../../../../shared/contracts/video'
import { videoSubmissionLimitSchema, type McpVideoBatch } from '../../../../shared/contracts/mcp-video'
import type { SubmitGeneration } from '../../../../shared/contracts/generation'
import type { GenerationContext, GenerationRecord } from '../ports/generation'

type Audit = NonNullable<GenerationRecord['videoAudit']>
type Route = ReturnType<NonNullable<GenerationContext['videoRoutes']>>[number]

export class VideoSubmissionGrant {
  private readonly routes: Route[]
  private remaining: number
  private pending = Promise.resolve()

  constructor(private readonly grantId: string, private readonly limit: number, workflowIds: string[],
    private readonly context: GenerationContext,
    private readonly find: (id: string) => GenerationRecord | undefined,
    private readonly loads: () => Map<string, number>,
    private readonly pause: (grantId: string) => void,
    private readonly enqueue: (input: SubmitGeneration, audit: Audit, check: (assetIds: string[]) => void) => Promise<unknown>) {
    videoSubmissionLimitSchema.parse(limit)
    const available = context.videoRoutes?.() ?? []
    this.routes = workflowIds.map((id) => {
      const matches = available.filter((route) => route.id === id)
      if (matches.length !== 1) throw new Error('视频工作流不可用或标识冲突，请重新选择')
      return matches[0]!
    })
    this.remaining = limit
  }

  status() {
    return { limit: this.limit, remaining: this.remaining, workflows: this.routes.map((route) => route.name) }
  }

  revoke() {
    this.pause(this.grantId)
  }

  options() {
    return { ...this.status(), routes: this.routes.map(({ id, provider, name, workflowId }) => ({ workflowConfigId: id, provider, name, workflowId })) }
  }

  lookup(projectId: string, requestId: string) {
    const job = this.find(requestId)
    if (!job?.videoAudit || job.preview.projectId !== projectId) return { requestId, error: '未查到该项目的 MCP 视频任务' }
    const { draftId, provider, workflowConfigId, taskId, remoteStatus, localQueue, cancelState } = job.preview
    const director = job.draft.director
    const outputs = [job.preview.draft, ...(job.preview.resultVideos ?? []), job.preview.final]
    return { requestId, draftId, provider, workflowConfigId, taskId, phase: job.phase, remoteStatus, localQueue, cancelState,
      ...(director ? { mode: director.mode, seconds: job.draft.duration, sampling: Boolean(job.preview.sampling),
        ...(director.mode === 'motion' ? {
          motionFrames: director.motionFrames ?? motionFramePlan(Math.round(job.draft.duration * 24)),
          motionStart: director.motionStart ?? 0, poseEnabled: director.poseEnabled, motionWidth: director.motionWidth
        } : {}),
        outputs: [...new Set(outputs.flatMap((media) => media?.outputLabel ? [media.outputLabel] : []))] } : {}) }
  }

  submit(batch: McpVideoBatch, authorize: (assetIds: string[]) => void) {
    // 多个 HTTP 请求共用本次授权，串行完成本地入队，避免并发超额或重复扣减。
    const run = this.pending.then(async () => {
      const items = []
      for (const item of batch.items) {
        authorize([])
        try {
          items.push(await this.submitOne(batch, item, authorize))
        } catch {
          items.push({ requestId: item.requestId, draftId: item.draftId, error: '请核对任务状态、草稿修订、引用和授权工作流，勿自动重提' })
        }
      }
      return { items, remaining: this.remaining }
    })
    this.pending = run.then(() => undefined, () => undefined)
    return run
  }

  private async submitOne(batch: McpVideoBatch, item: McpVideoBatch['items'][number], authorize: (assetIds: string[]) => void) {
    const { projectId, expectedRevision } = batch
    const { requestId, draftId, provider, workflowConfigId } = item
    const previous = this.find(requestId)
    if (previous) {
      const audit = previous.videoAudit
      if (!audit || previous.preview.projectId !== projectId || previous.preview.draftId !== draftId ||
        audit.revision !== expectedRevision || audit.provider !== provider || audit.requestedWorkflow !== workflowConfigId) {
        return { requestId, draftId, error: '请求 ID 已用于其他输入' }
      }
      return this.lookup(projectId, requestId)
    }
    if (this.remaining === 0) return { requestId, draftId, error: '本次视频提交额度已用完' }
    const draft = await this.context.draft(projectId, draftId, expectedRevision)
    authorize([])
    // 导演台只从本次预授权的同一线上 ID 中分配账号，绕开普通视频的分辨率路由。
    const auto = !draft.director && provider === 'auto' && !workflowConfigId ? this.context.resolveTarget?.(draft.resolution) : undefined
    const selectedId = workflowConfigId ?? (auto?.kind === 'comfyui' ? auto.workflowId : auto?.workflowConfigId)
    const kind = auto?.kind ?? provider
    const candidates = this.routes.filter((route) => (!selectedId || route.id === selectedId) &&
      (draft.director ? route.provider === 'rh' && route.workflowId === directorWorkflows[draft.director.mode].workflowId
        : !directorWorkflowIds.includes(route.workflowId)) &&
      (kind === 'auto' || kind === route.provider) && (auto?.kind !== 'comfyui' || route.accountId === auto.sourceId))
    if (!candidates.length) return { requestId, draftId, error: '指定来源或自动路由未命中授权工作流' }
    const loads = candidates.length > 1 ? this.loads() : new Map<string, number>()
    const route = candidates.sort((a, b) => (loads.get(a.accountId) ?? 0) - (loads.get(b.accountId) ?? 0))[0]!
    const workflow = this.context.workflow(route.id)
    if (workflow.accountId !== route.accountId || (workflow.provider === 'comfyui') !== (route.provider === 'comfyui')) {
      throw new Error('工作流来源已变化')
    }
    const check = (assetIds: string[]) => {
      authorize(assetIds)
      if (!this.context.videoRoutes?.().some((entry) => entry.id === route.id && entry.provider === route.provider &&
        entry.version === route.version && entry.accountId === route.accountId)) throw new Error('授权工作流已变化')
    }
    const audit = { grantId: this.grantId, limit: this.limit, revision: expectedRevision, provider,
      requestedWorkflow: workflowConfigId, workflowVersion: route.version }
    try {
      await this.enqueue({ projectId, draftId, requestId, expectedRevision, confirmed: true, queueWhenBusy: true,
        workflowConfigId: route.id, expectedAccountId: route.accountId, expectedWorkflowId: workflow.workflowId,
        target: route.provider === 'rh' ? { kind: 'rh', workflowConfigId: route.id }
          : { kind: 'comfyui', sourceId: route.accountId, workflowId: route.id } }, audit, check)
    } finally {
      // 即使事件通知失败，已持久化的请求仍计入额度。
      // -1 是可序列化的不限额标识，不能递减成 -2；有上限时仍按落库结果扣减。
      if (this.remaining > 0 && this.find(requestId)?.videoAudit?.grantId === this.grantId) this.remaining--
    }
    return this.lookup(projectId, requestId)
  }
}
