import { VirtualTableBody } from '@/components/ui/virtual-table-body'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Project } from '@contracts/workspace'
import type { PreviewSnapshot } from '@contracts/preview'
import type { ConsumptionEntry, ConsumptionFilter } from '@contracts/consumption'
import { useAccounts } from '@/features/accounts'
import { SelectField, SelectOption } from '@/components/ui/select-field'
import { Input } from '@/components/ui/input'
import { Table, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { desktop, unwrap } from '@/shared/lib/desktop'
import { OtherGenerationAnalytics } from './OtherGenerationAnalytics'
import { StorageAnalytics } from './StorageAnalytics'
import { VideoCharts } from './VideoCharts'
import { groupRecords, localDay, summarizePoints, summarizeTasks } from './video-statistics'

function Breakdown({ title, tasks, entries, dimension, label }: {
  title: string; tasks: PreviewSnapshot[]; entries: ConsumptionEntry[] | undefined
  dimension: 'accountId' | 'workflowId'; label: (id: string) => string
}) {
  const jobsByKey = groupRecords(tasks, (task) => task[dimension])
  const pointsByKey = groupRecords(entries ?? [], (entry) => entry[dimension])
  const keys = new Set([...jobsByKey.keys(), ...pointsByKey.keys()])
  const rows = [...keys].map((id) => ({ id, ...summarizeTasks(jobsByKey.get(id) ?? []), ...summarizePoints(pointsByKey.get(id) ?? []) }))
    .sort((left, right) => right.total - left.total)
  return <section className="analytics-section">
    <h3>{title}</h3>
    {rows.length === 0 ? <p className="muted">暂无记录</p> : <div className="management-table-scroll"><Table className="analytics-table">
      <TableHeader><TableRow><TableHead>{dimension === 'accountId' ? '账号' : '工作流 ID'}</TableHead>
        <TableHead>任务</TableHead><TableHead>成功</TableHead><TableHead>失败</TableHead><TableHead>取消</TableHead>
        <TableHead>成功率</TableHead><TableHead>已知积分</TableHead><TableHead>积分缺失 / 冲突</TableHead></TableRow></TableHeader>
      <VirtualTableBody items={rows} getKey={(row) => row.id} columns={8}>{(row) => <TableRow key={row.id}>
        <TableCell>{label(row.id)}</TableCell><TableCell>{row.total}</TableCell><TableCell>{row.success}</TableCell>
        <TableCell>{row.failed}</TableCell><TableCell>{row.cancelled}</TableCell>
        <TableCell>{row.success + row.failed > 0 ? `${(100 * row.success / (row.success + row.failed)).toFixed(1)}%` : '—'}</TableCell>
        <TableCell>{row.points ?? '—'}</TableCell><TableCell>{entries ? `${row.missing} / ${row.conflicting}` : '—'}</TableCell>
      </TableRow>}</VirtualTableBody>
    </Table></div>}
  </section>
}

export function AnalyticsPanel({ projects, tasks, taskError }: { projects: Project[]; tasks: PreviewSnapshot[] | undefined; taskError: Error | null }) {
  const accounts = useAccounts()
  const [projectId, setProjectId] = useState('')
  const [accountId, setAccountId] = useState('')
  const [from, setFrom] = useState(() => {
    const date = new Date()
    date.setDate(date.getDate() - 29)
    return localDay(date.toISOString())
  })
  const [to, setTo] = useState('')
  const invalidRange = Boolean(from && to && from > to)
  const filter: ConsumptionFilter = {
    ...(projectId ? { projectId } : {}), ...(accountId ? { accountId } : {}),
    ...(from ? { from: new Date(`${from}T00:00:00`).toISOString() } : {}),
    ...(to ? { to: new Date(`${to}T23:59:59.999`).toISOString() } : {})
  }
  const ledger = useQuery({
    queryKey: ['analytics', 'consumption', filter],
    queryFn: async () => unwrap(await desktop().consumptionLedger(filter)),
    enabled: !invalidRange, retry: false, refetchInterval: 10_000
  })
  const entries = ledger.data?.entries
  const ledgerDates = new Map(entries?.map((entry) => [entry.id, entry.submittedAt] as const))
  const filtered = (tasks ?? []).flatMap((task) => {
    if ((projectId && task.projectId !== projectId) || (accountId && task.accountId !== accountId)) return []
    const day = localDay(task.submittedAt ?? ledgerDates.get(task.id))
    if ((from && (!day || day < from)) || (to && (!day || day > to))) return []
    return [{ task, day }]
  })
  // 远端 ID 按生成来源与账号去重。受理待核对且没有远端 ID 的记录使用本地 ID。
  const visible = Array.from(groupRecords(filtered, ({ task }) => task.taskId
    ? JSON.stringify([task.provider ?? 'runninghub', task.accountId, task.taskId])
    : task.id).values(), ([item]) => item)
  const visibleTasks = visible.map(({ task }) => task)
  const summary = summarizeTasks(visibleTasks)
  const points = summarizePoints(entries ?? [])
  const daily = [...groupRecords(visible, ({ day }) => day).entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([day, items]) => ({ day, ...summarizeTasks(items.map(({ task }) => task)) }))
  const accountNames = new Map((accounts.data?.accounts ?? []).map((account) => [account.id, account.name]))
  const projectNames = new Map(projects.map((project) => [project.id, project.name]))
  const localSources = new Set((tasks ?? []).filter((task) => task.provider === 'comfyui').map((task) => task.accountId))
  const accountLabel = (id: string) => accountNames.get(id) ??
    `${localSources.has(id) ? '本地来源' : '历史账号'} ${id.slice(0, 8)}`
  const projectIds = new Set([...projectNames.keys(), ...(tasks ?? []).map((task) => task.projectId), ...(entries ?? []).map((entry) => entry.projectId)])
  const accountIds = new Set([...accountNames.keys(), ...(tasks ?? []).map((task) => task.accountId), ...(entries ?? []).map((entry) => entry.accountId)])
  return <section className="management-page analytics-page">
    <div className="management-toolbar"><h2>统计与分析</h2></div>
    <div className="analytics-filters">
      <label>项目<SelectField aria-label="项目" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
        <SelectOption value="">全部项目</SelectOption>{[...projectIds].map((id) => <SelectOption key={id} value={id}>{projectNames.get(id) ?? `历史项目 ${id.slice(0, 8)}`}</SelectOption>)}
      </SelectField></label>
      <label>账号<SelectField aria-label="账号" value={accountId} onChange={(event) => setAccountId(event.target.value)}>
        <SelectOption value="">全部账号</SelectOption>{[...accountIds].map((id) => <SelectOption key={id} value={id}>{accountLabel(id)}</SelectOption>)}
      </SelectField></label>
      <label>开始日期<Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
      <label>结束日期<Input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label>
    </div>
    {invalidRange ? <p className="field-error" role="alert">结束日期不能早于开始日期</p> : <>
      {taskError && <p className="field-error" role="alert">读取视频任务失败：{taskError.message}</p>}
      {accounts.error && <p className="field-error" role="alert">读取账号失败：{accounts.error.message}</p>}
      {ledger.error && <p className="field-error" role="alert">读取积分失败：{ledger.error.message}</p>}
      {!tasks && !taskError && <p role="status">正在读取视频任务…</p>}
      {ledger.isPending && <p role="status">正在读取积分记录…</p>}
      <dl className="analytics-summary">
        <div><dt>视频任务</dt><dd>{tasks ? summary.total : '—'}</dd></div>
        <div><dt>归档失败</dt><dd>{tasks ? summary.archiveFailed : '—'}</dd></div>
        <div><dt>已知积分</dt><dd>{points.points ?? '—'}</dd></div>
        <div><dt>积分缺失 / 冲突</dt><dd>{entries ? `${points.missing} / ${points.conflicting}` : '—'}</dd></div>
      </dl>
      <p className="muted">日期按提交时间统计。成功率按成功与失败的任务计算。积分统计覆盖 RunningHub 成功任务。</p>
      {tasks && <VideoCharts daily={daily} summary={summary} from={from} to={to} />}
      <StorageAnalytics projectId={projectId} projects={projectNames} />
      <OtherGenerationAnalytics projectId={projectId} accountId={accountId} projectIds={projects.map((project) => project.id)} from={from} to={to} />
      {tasks && <details className="analytics-section analytics-card"><summary>每日任务明细</summary>
        {daily.length === 0 ? <p className="muted">当前筛选范围内暂无视频任务</p> : <div className="management-table-scroll"><Table className="analytics-table">
          <TableHeader><TableRow><TableHead>提交日期</TableHead><TableHead>任务</TableHead><TableHead>成功</TableHead><TableHead>失败</TableHead>
            <TableHead>取消</TableHead><TableHead>未确认终态</TableHead><TableHead>归档失败</TableHead></TableRow></TableHeader>
          <VirtualTableBody items={daily} getKey={(row) => row.day} columns={7} resetKey={`${projectId}/${accountId}/${from}/${to}`}>{(row) => <TableRow key={row.day}><TableCell>{row.day || '日期未知'}</TableCell>
            <TableCell>{row.total}</TableCell>
            <TableCell>{row.success}</TableCell><TableCell>{row.failed}</TableCell>
            <TableCell>{row.cancelled}</TableCell><TableCell>{row.pending}</TableCell><TableCell>{row.archiveFailed}</TableCell>
          </TableRow>}</VirtualTableBody>
        </Table></div>}
      </details>}
      {tasks && <><Breakdown title="按账号对比" tasks={visibleTasks} entries={entries} dimension="accountId" label={accountLabel} />
        <Breakdown title="按工作流对比" tasks={visibleTasks} entries={entries} dimension="workflowId" label={(id) => id || '工作流未知'} /></>}
    </>}
  </section>
}
