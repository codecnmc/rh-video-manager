import { EChart } from './EChart'
import { groupRecords, localDay, type TaskSummary } from './video-statistics'

const statuses = [
  { key: 'success', label: '生成成功', color: '#098b91' },
  { key: 'failed', label: '生成失败', color: '#d16563' },
  { key: 'cancelled', label: '已取消', color: '#dca44d' },
  { key: 'pending', label: '未确认终态', color: '#aab9c8' }
] as const

type DaySummary = TaskSummary & { day: string }
const empty: TaskSummary = { total: 0, success: 0, failed: 0, cancelled: 0, pending: 0, archiveFailed: 0 }

function trendBuckets(daily: DaySummary[], from: string, to: string) {
  const dated = daily.filter((row) => row.day)
  const start = from || dated.at(-1)?.day
  const end = to || dated[0]?.day
  if (!dated.length || !start || !end) return { buckets: [], monthly: false }
  const first = new Date(`${start}T12:00:00`)
  const last = new Date(`${end}T12:00:00`)
  if (last.getTime() - first.getTime() > 61 * 86400000) {
    const months = groupRecords(dated, ({ day }) => day.slice(0, 7))
    return { monthly: true, buckets: [...months].reverse().map(([day, rows]) => ({
      day, ...rows.reduce((sum, row) => ({
        total: sum.total + row.total, success: sum.success + row.success, failed: sum.failed + row.failed,
        cancelled: sum.cancelled + row.cancelled, pending: sum.pending + row.pending, archiveFailed: sum.archiveFailed + row.archiveFailed
      }), empty)
    })) }
  }
  const dayRows = new Map(dated.map((row) => [row.day, row]))
  const buckets: DaySummary[] = []
  for (const date = first; date <= last; date.setDate(date.getDate() + 1)) {
    const day = localDay(date.toISOString())
    buckets.push(dayRows.get(day) ?? { ...empty, day })
  }
  return { buckets, monthly: false }
}

export function VideoCharts({ daily, summary, from, to }: { daily: DaySummary[]; summary: TaskSummary; from: string; to: string }) {
  const { buckets, monthly } = trendBuckets(daily, from, to)
  const series = statuses.map(({ key, label, color }) => ({
    type: 'bar' as const, name: label, stack: 'tasks', data: buckets.map((row) => row[key]),
    barMaxWidth: 28, itemStyle: { color }
  }))
  return <div className="analytics-charts">
    <section className="analytics-card">
      <h3>{monthly ? '每月视频任务趋势' : '每日视频任务趋势'}</h3>
      {buckets.length ? <EChart label={monthly ? '按月显示视频任务状态的堆叠柱状图' : '按日显示视频任务状态的堆叠柱状图'} option={{
        tooltip: { trigger: 'axis', renderMode: 'richText', axisPointer: { type: 'shadow' } },
        grid: { left: 42, right: 14, bottom: 32, top: 20 },
        xAxis: { type: 'category', data: buckets.map((row) => monthly ? row.day : row.day.slice(5)), axisLabel: { hideOverlap: true } },
        yAxis: { type: 'value', minInterval: 1 },
        series
      }} /> : <p className="analytics-chart-empty muted">当前筛选范围内暂无有日期的任务</p>}
    </section>
    <section className="analytics-card analytics-status">
      <h3>视频任务状态</h3>
      {summary.total > 0 && <EChart label="视频任务状态环形图" option={{
        tooltip: { trigger: 'item', renderMode: 'richText' },
        series: [{ type: 'pie', radius: ['53%', '78%'], label: { show: false },
          data: statuses.map(({ key, label, color }) => ({ name: label, value: summary[key], itemStyle: { color } })) }]
      }} />}
      <ul className="analytics-legend">{statuses.map(({ key, label, color }) => <li key={key}>
        <span aria-hidden="true" style={{ backgroundColor: color }} /><span>{label}</span><strong>{summary[key]}</strong>
      </li>)}</ul>
    </section>
  </div>
}
