import { z } from 'zod'
import { directorSchema, videoDraftFields } from './video'

export const videoSubmissionLimitSchema = z.union([z.literal(-1), z.number().int().min(1).max(1000)])

export const mcpDraftScopeSchema = z.object({ projectId: z.string().uuid() })
export const mcpVideoBatchSchema = mcpDraftScopeSchema.extend({
  expectedRevision: z.number().int().nonnegative(),
  items: z.array(z.strictObject({
    requestId: z.string().uuid(), draftId: z.string().uuid(),
    provider: z.enum(['auto', 'rh', 'comfyui']).default('auto'),
    workflowConfigId: z.string().uuid().optional()
  })).min(1).max(100)
})
export type McpVideoBatch = z.infer<typeof mcpVideoBatchSchema>
export const videoAuditSchema = z.object({
  grantId: z.string().uuid(), limit: z.union([z.literal(-1), z.number().int().positive()]), revision: z.number().int().nonnegative(),
  provider: z.enum(['auto', 'rh', 'comfyui']), requestedWorkflow: z.string().uuid().optional(),
  workflowVersion: z.string().min(1)
})
export type VideoAudit = z.infer<typeof videoAuditSchema>
export const mcpSaveVideoGroupSchema = mcpDraftScopeSchema.extend({
  expectedRevision: z.number().int().nonnegative(),
  id: z.string().uuid().nullable(),
  name: z.string().trim().min(1).max(100)
})
export type McpSaveVideoGroup = z.infer<typeof mcpSaveVideoGroupSchema>
export const mcpSaveDraftSchema = mcpDraftScopeSchema.extend({
  expectedRevision: z.number().int().nonnegative(),
  draft: videoDraftFields.omit({ id: true, promptDocument: true, timingSamples: true }).extend({
    id: z.string().uuid().nullable(), director: directorSchema.optional()
  })
})
export const mcpDraftWriteSchema = mcpSaveDraftSchema.extend({
  draft: mcpSaveDraftSchema.shape.draft.partial({ resolution: true })
})
export const mcpReferenceScopeSchema = mcpDraftScopeSchema.extend({ draftId: z.string().uuid() })
export type McpSaveDraft = z.infer<typeof mcpDraftWriteSchema>
