import type { ConsumptionEntry } from '@contracts/consumption'
import type { PreviewSnapshot } from '@contracts/preview'
import { sumDecimals } from '../../../../shared/decimal-sum'

export function localDay(value: string | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
}

export function summarizeTasks(tasks: PreviewSnapshot[]) {
  let success = 0, failed = 0, cancelled = 0, archiveFailed = 0
  for (const task of tasks) {
    if (task.remoteStatus === 'success') success++
    if (task.remoteStatus === 'failed') failed++
    if (task.remoteStatus === 'cancelled') cancelled++
    if (task.remoteStatus === 'success' && task.finalArchive?.status === 'failed') archiveFailed++
  }
  return { total: tasks.length, success, failed, cancelled, archiveFailed, pending: tasks.length - success - failed - cancelled }
}

export type TaskSummary = ReturnType<typeof summarizeTasks>

export function summarizePoints(entries: ConsumptionEntry[]) {
  const known: string[] = []
  let conflicting = 0
  let missing = 0
  for (const { consumption } of entries) {
    if (consumption?.conflictingFields.includes('points')) conflicting++
    else if (consumption?.points != null) known.push(consumption.points)
    else missing++
  }
  return { points: known.length ? sumDecimals(known) : null, missing, conflicting }
}

export function groupRecords<T, Key>(items: T[], keyOf: (item: T) => Key) {
  const groups = new Map<Key, [T, ...T[]]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return groups
}
