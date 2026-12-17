import { z } from 'zod'

export const releaseProgressSchema = z.object({
  phase: z.enum(['connecting', 'downloading', 'verifying', 'extracting']),
  received: z.number().int().nonnegative(),
  total: z.number().int().positive(),
  retrying: z.boolean()
})
export type ReleaseProgress = z.infer<typeof releaseProgressSchema>

export interface ReleaseUpdate {
  currentVersion: string
  latestVersion: string
  available: boolean
  notes: string
  size: number | null
  incremental: boolean
  installable: boolean
}
