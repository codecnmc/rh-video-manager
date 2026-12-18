import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { startAssetMcpSchema } from '../src/shared/contracts/mcp.ts'
import { videoAuditSchema, videoSubmissionLimitSchema, type McpVideoBatch } from '../src/shared/contracts/mcp-video.ts'
import { VideoSubmissionGrant } from '../src/main/modules/jobs/application/video-submission-grant.ts'
import type { GenerationContext, GenerationRecord } from '../src/main/modules/jobs/ports/generation.ts'

function setup(limit: number) {
  const projectId = randomUUID(), accountId = randomUUID(), workflowId = randomUUID(), grantId = randomUUID()
  const records = new Map<string, GenerationRecord>()
  let enqueued = 0
  const draft = { id: randomUUID(), title: '额度测试', description: '', prompt: '', promptDocument: '', duration: 8,
    aspectRatio: '9:16' as const, resolution: '720P' as const, instance: 'default' as const, instanceMode: 'auto' as const }
  const unexpected = () => { throw new Error('测试不得调用付费或文件接口') }
  const context: GenerationContext = {
    videoRoutes: () => [{ id: workflowId, accountId, name: '授权工作流', provider: 'rh', version: 'v1' }],
    workflow: () => ({ accountId, workflowId: '123456789012' }),
    draft: async (_projectId, id) => ({ ...draft, id }), references: unexpected, credential: unexpected, capacity: unexpected
  }
  const grant = new VideoSubmissionGrant(grantId, limit, [workflowId], context, (id) => records.get(id), () => new Map(),
    () => undefined, async (input, audit, check) => {
      check([])
      videoAuditSchema.parse(audit)
      enqueued += 1
      records.set(input.requestId, { id: input.requestId, phase: 'waiting', createdAt: new Date().toISOString(), references: [],
        draft: { ...draft, id: input.draftId }, videoAudit: audit, previewDefinition: null,
        preview: { id: input.requestId, taskId: '', workflowId: '123456789012', workflowConfigId: workflowId, accountId,
          projectId, draftId: input.draftId, connection: 'disconnected', remoteStatus: 'queued', stage: '本地等待',
          capabilities: { status: 'ready', sampling: false, draft: false, final: true, unclassifiedOutputs: 0 },
          step: 0, total: 0, samplingStep: 0, samplingTotal: 0, sampling: null, draft: null, final: null, notice: '', cancelState: 'none' } })
    })
  const batch = (): McpVideoBatch => ({ projectId, expectedRevision: 0,
    items: [{ requestId: randomUUID(), draftId: randomUUID(), provider: 'rh' }] })
  return { grant, batch, get enqueued() { return enqueued } }
}

test('视频额度允许 -1，未指定时默认 -1，零、其他负数和非整数仍拒绝', () => {
  for (const value of [-1, 1, 1000]) assert.equal(videoSubmissionLimitSchema.safeParse(value).success, true)
  for (const value of [-2, 0, 1.5, 1001, Infinity]) assert.equal(videoSubmissionLimitSchema.safeParse(value).success, false)
  const input = { projectId: randomUUID(), writeEnabled: true, minutes: 60,
    videoSubmission: { workflowIds: [randomUUID()] } }
  assert.equal(startAssetMcpSchema.parse(input).videoSubmission?.limit, -1)
  assert.equal(startAssetMcpSchema.safeParse({ ...input, writeEnabled: false }).success, false)
})

test('不限额多次入队始终返回 -1，幂等重试不重复入队', async () => {
  const app = setup(-1)
  const first = app.batch()
  await app.grant.submit(first, () => undefined)
  await app.grant.submit(first, () => undefined)
  for (let index = 0; index < 4; index++) await app.grant.submit(app.batch(), () => undefined)
  assert.equal(app.enqueued, 5)
  assert.equal(app.grant.status().limit, -1)
  assert.equal(app.grant.status().remaining, -1)
})

test('正数额度仍限制落库数量，授权校验失败不消耗额度', async () => {
  const app = setup(2)
  await assert.rejects(app.grant.submit(app.batch(), () => { throw new Error('授权已撤销') }), /授权已撤销/)
  assert.equal(app.grant.status().remaining, 2)
  await app.grant.submit(app.batch(), () => undefined)
  await app.grant.submit(app.batch(), () => undefined)
  const result = await app.grant.submit(app.batch(), () => undefined)
  assert.equal(app.enqueued, 2)
  assert.equal(app.grant.status().remaining, 0)
  assert.match(JSON.stringify(result), /额度已用完/)
})
