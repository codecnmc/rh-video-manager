import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { submitGenerationSchema } from '../../../shared/contracts/generation'
import { videoAuditSchema } from '../../../shared/contracts/mcp-video'
import { videoDraftSchema } from '../../../shared/contracts/video'
import { previewSnapshotSchema } from '../../../shared/contracts/preview'
import type { GenerationRecord, GenerationRepository } from '../../modules/jobs'
import type { PreviewMedia } from '../../../shared/contracts/preview'

const recordSchema = z.object({
  videoAudit: videoAuditSchema.optional(),
  id: z.string().uuid(), queuedInput: submitGenerationSchema.optional(), phase: z.enum(['waiting', 'preparing', 'submitting', 'accepted', 'uncertain', 'rejected']),
  createdAt: z.string().datetime(), draft: videoDraftSchema, preview: previewSnapshotSchema,
  previewDefinition: z.string().max(2 * 1024 * 1024).nullable(),
  previewDefinitionRecoveredAt: z.string().datetime().optional(),
  replacedTaskIds: z.array(z.string().uuid()).max(100).optional(),
  regenerationConfirmedAt: z.string().datetime().optional(),
  continuityRequest: z.object({ tailSeconds: z.number().int().min(1).max(5) }).optional(),
  references: z.array(z.object({ id: z.string().uuid(), draftId: z.string().uuid(), assetId: z.string().uuid(),
    kind: z.enum(['image', 'video', 'audio']), label: z.string().regex(/^<(Picture|Video|Audio) [1-9]\d*>$/),
    name: z.string().max(500), size: z.number().int().nonnegative() })).max(15)
}) satisfies z.ZodType<GenerationRecord>

export class SqliteGenerationRepository implements GenerationRepository {
  constructor(private readonly database: DatabaseSync,
    private readonly samplingFiles?: { save(id: string, media: PreviewMedia): PreviewMedia }) {}
  findById(id: string): GenerationRecord | undefined {
    // 轮询事件只读取目标快照，避免在窗口消息线程上解析全部历史提示词。
    const row = this.database.prepare('SELECT snapshot FROM generation_jobs WHERE id = ?').get(id)
    return row ? recordSchema.parse(JSON.parse(String(row.snapshot)) as unknown) : undefined
  }
  list(): GenerationRecord[] {
    return this.database.prepare('SELECT snapshot FROM generation_jobs ORDER BY created_at DESC, id').all()
      .map((row) => {
        try { return recordSchema.parse(JSON.parse(String(row.snapshot)) as unknown) }
        catch {
          // 任务快照可能来自更新版本，不能跳过未完成任务或向日志输出提示词。
          throw Object.assign(new Error('视频任务快照格式不兼容'), { code: 'GENERATION_SNAPSHOT_INVALID' })
        }
      })
  }
  listPreviews() {
    // 列表仅读取预览投影，不为展示任务队列解码历史提示词、工作流和引用快照。
    try {
      return this.database.prepare("SELECT json_extract(snapshot, '$.preview') AS preview FROM generation_jobs ORDER BY created_at DESC, id").all()
        .map((row) => previewSnapshotSchema.parse(JSON.parse(String(row.preview)) as unknown))
    } catch {
      throw Object.assign(new Error('视频任务快照格式不兼容'), { code: 'GENERATION_SNAPSHOT_INVALID' })
    }
  }
  save(record: GenerationRecord): void {
    recordSchema.parse(record)
    if (this.samplingFiles && record.preview.sampling?.source.startsWith('data:')) {
      record = { ...record, preview: { ...record.preview, sampling: this.samplingFiles.save(record.id, record.preview.sampling) } }
    }
    this.database.exec('BEGIN IMMEDIATE')
    try {
      this.database.prepare(`INSERT INTO generation_jobs (id, created_at, snapshot) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot`).run(record.id, record.createdAt, JSON.stringify(record))
      const reference = this.database.prepare('INSERT OR IGNORE INTO generation_job_assets (job_id, asset_id) VALUES (?, ?)')
      for (const item of record.references) reference.run(record.id, item.assetId)
      if (record.preview.finalArchive?.status === 'ready' && record.preview.finalArchive.assetId) reference.run(record.id, record.preview.finalArchive.assetId)
      if (record.preview.continuityReference?.status === 'ready') {
        for (const id of [record.preview.continuityReference.videoAssetId, record.preview.continuityReference.frameAssetId]) {
          if (id) reference.run(record.id, id)
        }
      }
      this.database.exec('COMMIT')
    } catch (error) { this.database.exec('ROLLBACK'); throw error }
  }
}
