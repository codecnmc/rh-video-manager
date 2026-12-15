import { z } from 'zod'
import { mcpNameSchema } from './mcp'
import { generationTargetSchema } from './generation-sources'

export const editorModeSchema = z.enum(['edit', 'preview', 'split'])
export const sidebarModuleSchema = z.enum(['video', 'assembly', 'assets', 'voices', 'voice-design', 'voice-clone', 'image-generation', 'script-library'])
export const defaultSidebarModules: readonly SidebarModule[] = ['video', 'assembly', 'assets', 'voices', 'voice-design', 'voice-clone']
export type SidebarModule = z.infer<typeof sidebarModuleSchema>
export const sidebarModuleLabels: Record<SidebarModule, string> = { video: '视频生成', assembly: '排片剪辑库', assets: '素材库', voices: '公共音色库', 'voice-design': '音色设计', 'voice-clone': '声音克隆', 'image-generation': '素材生成', 'script-library': '剧本库' }
export const appPreferencesSchema = z.strictObject({
  editorMode: editorModeSchema,
  editorFontSize: z.number().int().min(12).max(24),
  taskNotifications: z.boolean(),
  onboardingVersion: z.number().int().min(0).optional(),
  initializationVersion: z.number().int().min(0).optional(),
  initializationStarted: z.boolean().optional(),
  initializationProvider: z.enum(['runninghub', 'comfyui']).optional(),
  initializationProjectId: z.string().uuid().optional(),
  initializationAccountId: z.string().uuid().optional(),
  initializationSourceId: z.string().uuid().optional(),
  initializationRoutingRuleId: z.string().uuid().optional(),
  initializationIntegrationsDone: z.boolean().optional(),
  initializationTarget: generationTargetSchema.optional(),
  sidebarModules: z.array(sidebarModuleSchema).max(8).refine((items) => new Set(items).size === items.length).optional(),
  mcpAutoStart: z.boolean().optional(),
  mcpName: mcpNameSchema.optional(),
  assetLibraryView: z.enum(['details', 'tiles']).optional(),
  imageGenerationCardSize: z.number().int().min(220).max(400).multipleOf(20).optional(),
  lastProjectId: z.string().uuid().nullable().optional(),
  assemblySelections: z.record(z.string().regex(/^(public|[0-9a-f-]{36})$/i), z.string().uuid().nullable()).optional()
})
export const settingsDirectorySchema = z.enum(['data', 'logs', 'media'])
export type AppPreferences = z.infer<typeof appPreferencesSchema>
export type EditorMode = z.infer<typeof editorModeSchema>
export type SettingsDirectory = z.infer<typeof settingsDirectorySchema>
export interface MediaStorageStatus {
  directory: string
  pendingDirectory: string | null
  cleanupDirectory: string | null
  error: string
}
export interface AppInformation { version: string; dataDirectory: string; logsDirectory: string; availableBytes: number | null; mediaStorage?: MediaStorageStatus; manualRestartRequired?: boolean }
