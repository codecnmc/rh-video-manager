import { z } from 'zod'
import { mcpNameSchema } from './mcp'
import { comfySourceSchema } from './generation-sources'
import { builtinSkillIdSchema } from './skills'
import { sidebarModuleSchema } from './settings'
import type { SidebarModule } from './settings'

export const initialWorkflows = [
  { workflowId: '2120072481859006465', name: 'H3 视频生成', kind: 'video', required: true },
  { workflowId: '2120362280813682689', name: '声音克隆', kind: 'audio', required: false },
  { workflowId: '2120361636077850626', name: '音色设计', kind: 'audio', required: false }
] as const
export const initializeSourceSchema = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('runninghub'), accountId: z.string().uuid().nullable(), name: z.string().trim().min(1).max(100),
    apiKey: z.string().trim().max(512), voiceClone: z.boolean(), voiceDesign: z.boolean() }),
  z.object({ provider: z.literal('comfyui'), source: comfySourceSchema })
])
export type InitializeSource = z.infer<typeof initializeSourceSchema>
export const initializeIntegrationsSchema = z.object({ skills: z.array(builtinSkillIdSchema).max(5), mcp: z.boolean(),
  mcpName: mcpNameSchema,
  installMcp: z.boolean(), writeEnabled: z.boolean(), minutes: z.union([z.literal(-1), z.number().int().min(5).max(120)]) })
export type InitializeIntegrations = z.infer<typeof initializeIntegrationsSchema>
export const completeInitializationSchema = z.object({ sidebarModules: z.array(sidebarModuleSchema).min(1).max(8) })
export interface InitializationStatus {
  mcpName: string
  provider: 'runninghub' | 'comfyui' | null
  required: boolean
  projectId: string | null
  accountId: string | null
  sourceId: string | null
  dataDirectory: string
  pendingDataDirectory: string | null
  dataDirectoryError: string
  sidebarModules: SidebarModule[] | null
}
export interface InitializationIntegrationResult { messages: string[]; mcpInstalled: boolean }
