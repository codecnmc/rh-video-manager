export interface ReleaseUpdate {
  currentVersion: string
  latestVersion: string
  available: boolean
  notes: string
  size: number | null
  incremental: boolean
}
