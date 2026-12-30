import { TaskDiagnosticsDialog } from './TaskDiagnosticsDialog'
import { SelectOption } from '@/components/ui/select-field'
import { confirmAction } from '@/components/ui/confirmation'
import { SelectField } from '@/components/ui/select-field'
import { Table, TableHeader, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { useMemo, useState, type ReactNode } from 'react'
import { VirtualTableBody } from '@/components/ui/virtual-table-body'
import { ListPagination, useListPage } from '@/components/ui/virtual-list'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import type { QueueCommand } from '@contracts/generation'
import { faPause, faPlay, faAnglesUp, faAnglesDown, faStop, faPlugCircleXmark, faEye, faRotateRight, faFileLines, faUnlock, faCheck } from '@fortawesome/free-solid-svg-icons'
import type { PreviewSnapshot, RemoteStatus } from '@contracts/preview'
import type { Project } from '@contracts/workspace'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { desktop, unwrap } from '@/shared/lib/desktop'
import { summarizeQueue, queueStatus, canResolveTask } from '../queue-state'
import { useTaskBatch } from '../use-task-batch'
import { CheckboxField } from '@/components/ui/checkbox-field'
import { TaskTiming } from './TaskTiming'
import { TaskDuration } from './TaskDuration'

const statusLabels = { unknown: '状态待确认', queued: '远端排队中', running: '生成中', success: '远端已完成', failed: '失败', cancelled: '已取消' }

function queueLabel(task: PreviewSnapshot) {
  if (task.localQueue) return task.localQueue.paused ? '本地已暂停' : '本地排队中'
  const status = queueStatus(task)
  if (status === 'cancelled' && task.manualCancellationConfirmedAt) return '已取消·人工确认'
  if (['success', 'failed', 'cancelled'].includes(status)) return statusLabels[status]
  if (task.cancelState === 'rejected') return '取消被拒绝'
  if (task.cancelState === 'uncertain') return '取消结果不明'
  if (task.cancelState === 'requested') return '已取消'
  return statusLabels[task.remoteStatus]
}

export function TaskQueue({ tasks, projects, actions, loading, error, onReload, onSelect, onDisconnect, onNotice }: {
  tasks: PreviewSnapshot[]; projects: Project[]; actions?: ReactNode; loading: boolean; error: string | undefined; onReload: () => void
  onSelect: (task: PreviewSnapshot) => void; onDisconnect: (id: string) => Promise<void>; onNotice: (message: string) => void
}) {
  const [filter, setFilter] = useState<RemoteStatus | 'all'>('all')
  const [selectedProject, setSelectedProject] = useState('all')
  const [pending, setPending] = useState<string | null>(null)
  const batch = useTaskBatch(onReload, onNotice)
  const actionBusy = pending !== null || batch.busy
  const projectId = projects.some((project) => project.id === selectedProject) ? selectedProject : 'all'
  const scoped = useMemo(() => tasks.filter((task) => projectId === 'all' || task.projectId === projectId), [tasks, projectId])
  const counts = useMemo(() => summarizeQueue(scoped), [scoped])
  const visible = useMemo(() => scoped.filter((task) => filter === 'all' || queueStatus(task) === filter), [scoped, filter])
  const paging = useListPage(visible, `${projectId}/${filter}`)
  const selectable = visible.filter((task) => task.taskId && !['success', 'failed', 'cancelled'].includes(queueStatus(task)))
  const chosen = selectable.filter((task) => batch.selected.includes(task.id))
  const projectIndex = useMemo(() => new Map(projects.map((project) => [project.id, { project, drafts: new Map(project.videoDrafts.map((draft) => [draft.id, draft])) }])), [projects])
  const waitingIndex = useMemo(() => {
    const queues = new Map<string, PreviewSnapshot[]>()
    for (const task of tasks) if (task.localQueue) { const queue = queues.get(task.accountId) ?? []; queue.push(task); queues.set(task.accountId, queue) }
    const positions = new Map<string, { position: number; total: number }>()
    for (const queue of queues.values()) queue.sort((a, b) => a.localQueue!.order - b.localQueue!.order).forEach((task, index) => positions.set(task.id, { position: index + 1, total: queue.length }))
    return positions
  }, [tasks])
  async function control(task: PreviewSnapshot, action: QueueCommand['action']) {
    if (action === 'resume' && !await confirmAction('继续本地排队？有空位后将按入队时的内容自动上传并付费生成。')) return
    if (action === 'cancel' && !await confirmAction('取消本地等待？此任务将不再提交到 RunningHub。')) return
    setPending(task.id)
    try {
      unwrap(await desktop().controlGenerationQueue({ id: task.id, action }))
      onReload()
    } catch (error) { onNotice(error instanceof Error ? error.message : '调整队列失败') }
    finally { setPending(null) }
  }
  async function cancel(task: PreviewSnapshot) {
    if (!(await confirmAction(task.provider === 'comfyui' ? '终止指定 ComfyUI 任务？运行项请求中断，等待项移出队列。' : '向原账户请求取消此远端任务？取消不保证退款，也不会立即确认终止。'))) return
    setPending(task.id)
    try { unwrap(await desktop().cancelTask(task.id)); onReload(); onNotice(task.provider === 'comfyui' ? '已处理终止请求' : '已处理取消请求，请以任务列表为准') }
    catch (error) { onNotice(error instanceof Error ? error.message : '取消失败') }
    finally { setPending(null) }
  }
  async function refreshResults(task: PreviewSnapshot) {
    if (!(await confirmAction('仅重新获取已有任务结果，不重新生成、不新增生成费用。将按当前线上工作流补回输出角色，请确认该工作流从提交以来未被修改。'))) return
    setPending(task.id)
    try {
      unwrap(await desktop().refreshGenerationResults(task.id, task.provider !== 'comfyui'))
      onReload()
      onNotice('正在重新获取已有结果，不会重新生成')
    } catch (error) { onNotice(error instanceof Error ? error.message : '结果获取失败') }
    finally { setPending(null) }
  }
  const [diagnosticId, setDiagnosticId] = useState<string | null>(null)
  const diagnosticTask = tasks.find(task => task.id === diagnosticId)
  async function releaseReservation(task: PreviewSnapshot) {
    if (!await confirmAction(`手动解除任务 ${task.taskId} 的本地占位？\n请先在 RunningHub 核对原任务。此操作不取消远端任务，不代表已终止或退款；若原任务仍在运行，再次提交可能重复计费。\n原任务与监听会保留，平台实际容量仍会检查。`)) return
    setPending(task.id)
    try {
      unwrap(await desktop().releaseGenerationReservation(task.id, task.taskId, true))
      onReload(); onNotice('已解除本地占位，原任务远端状态与监听保留')
    } catch (error) { onNotice(error instanceof Error ? error.message : '解除占位失败') }
    finally { setPending(null) }
  }
  return <section className="task-queue-panel" aria-label="任务队列" aria-busy={loading}>
    {diagnosticTask && <TaskDiagnosticsDialog task={diagnosticTask} onClose={() => setDiagnosticId(null)} />}
    <div className="queue-heading"><h2>任务队列</h2><div className="queue-heading-actions">
      <Button variant="ghost" size="icon" title="刷新本地任务列表" aria-label="刷新本地任务列表" disabled={loading} onClick={onReload}><FontAwesomeIcon icon={faRotateRight} spin={loading} /></Button>{actions}</div>
    </div>
    <div className="queue-toolbar"><SelectField disabled={actionBusy} aria-label="筛选任务所属项目" value={projectId} onChange={(event) => { setSelectedProject(event.target.value); batch.setSelected([]) }}><SelectOption value="all">全部项目</SelectOption>{projects.map((project) => <SelectOption key={project.id} value={project.id}>{project.name}</SelectOption>)}</SelectField>
      <ToggleGroup type="single" value={filter} className="queue-filters" aria-label="任务状态筛选">{([{ id: 'all', label: '全部' }, { id: 'running', label: '运行中' }, { id: 'queued', label: '排队中' }, { id: 'success', label: '已完成' }, { id: 'failed', label: '失败' }, { id: 'cancelled', label: '已取消' }, { id: 'unknown', label: '待确认' }] as const).map((item) =>
        <ToggleGroupItem disabled={actionBusy} value={item.id} className={filter === item.id ? 'active' : ''} key={item.id} onClick={() => { setFilter(item.id); batch.setSelected([]) }}>{item.label}<span>{item.id === 'all' ? counts.total : counts[item.id]}</span></ToggleGroupItem>)}</ToggleGroup></div>
    {chosen.length > 0 && <div className="button-row queue-batch-actions"><span>已选 {chosen.length} 项</span>
      <Button variant="outline" disabled={actionBusy || chosen.some((task) => ['requested', 'requesting'].includes(task.cancelState))} onClick={() => void batch.run(chosen, 'cancel')}><FontAwesomeIcon icon={faStop} />请求取消</Button>
      <Button variant="outline" disabled={actionBusy || !chosen.every(canResolveTask)} onClick={() => void batch.run(chosen, 'confirm')}><FontAwesomeIcon icon={faCheck} />确认已取消</Button>
      <Button variant="outline" disabled={actionBusy || !chosen.every((task) => canResolveTask(task) && !task.localReservationReleasedAt)} onClick={() => void batch.run(chosen, 'release')}><FontAwesomeIcon icon={faUnlock} />仅解除占位</Button>
      <Button variant="ghost" disabled={actionBusy} onClick={() => batch.setSelected([])}>取消选择</Button></div>}
    {error && <p className="field-error" role="alert">{error}</p>}
    <div className="queue-scroll"><Table className="task-table video-task-table"><TableHeader><TableRow><TableHead scope="col" className="queue-selection"><CheckboxField aria-label="选择当前筛选下全部未结束任务" disabled={actionBusy || !selectable.length} checked={selectable.length > 0 && chosen.length === selectable.length} onChange={(event) => batch.setSelected(event.target.checked ? selectable.map((task) => task.id) : [])} /></TableHead><TableHead scope="col">任务 ID</TableHead><TableHead scope="col">项目 / 视频草稿</TableHead><TableHead scope="col">成片时长</TableHead><TableHead scope="col">状态</TableHead><TableHead scope="col">预览</TableHead><TableHead scope="col">操作</TableHead></TableRow></TableHeader>
      <VirtualTableBody items={paging.rows} getKey={(task) => task.id} columns={7} paginate={false} resetKey={`${projectId}/${filter}/${paging.page}/${paging.size}`}>{(task) => {
        const indexed = projectIndex.get(task.projectId)
        const project = indexed?.project
        const draft = indexed?.drafts.get(task.draftId)
        const { position, total } = waitingIndex.get(task.id) ?? { position: 0, total: 0 }
        const terminal = ['success', 'failed', 'cancelled'].includes(queueStatus(task))
        const stale = !terminal && task.cancelState === 'none' && Boolean(task.previewMonitoring?.staleSince)
        return <TableRow key={task.id}><TableCell className="queue-selection"><CheckboxField aria-label={`选择任务 ${task.taskId || task.id}`} disabled={actionBusy || terminal || !task.taskId} checked={chosen.some((item) => item.id === task.id)} onChange={(event) => batch.setSelected((current) => event.target.checked ? [...current, task.id] : current.filter((id) => id !== task.id))} /></TableCell><TableCell className="task-id" title={task.taskId || task.id}>{task.taskId || (task.localQueue ? '本地等待' : task.remoteStatus === 'cancelled' ? '未提交' : '尚未取得远端 ID')}<small>{task.provider === 'comfyui' ? `ComfyUI · ${task.sourceName ?? '本地来源'}` : 'RunningHub'}</small></TableCell><TableCell title={`${project?.name ?? '项目不可用'} / ${draft?.title ?? '草稿不可用'}`}>{draft?.title ?? '草稿不可用'}<small className="queue-project-name">{project?.name ?? '项目不可用'}</small></TableCell>
          <TableCell className="queue-duration-cell"><TaskDuration task={task} /></TableCell>
          <TableCell className="queue-status-cell"><div className="queue-status-heading"><span className={`task-status queue-status-badge status-${queueStatus(task)}`}>{queueLabel(task)}</span>
            {(task.notice || task.stage || task.manualCancellationConfirmedAt || task.localReservationReleasedAt || task.cancelState !== 'none') && <details className="queue-status-details"><summary>详情</summary>
              {task.manualCancellationConfirmedAt && <p>最后远端状态：{statusLabels[task.remoteStatus]} · 人工确认非平台回执，不代表退款</p>}
              {(task.notice || task.stage) && <p>{task.notice || task.stage}</p>}
              {task.localReservationReleasedAt && <p>{task.cancelState === 'requested' ? '取消已受理 · 已解除本地占位，不再自动核实' : '已解除本地占位 · 不代表远端已取消'}</p>}
              {!terminal && task.cancelState !== 'none' && <p>{task.cancelState === 'requested' ? '取消已受理，正在核对远端终态；不保证退款' : task.cancelState === 'requesting' ? '正在请求取消' : '取消异常待核对'}</p>}
            </details>}</div>
            <small className="queue-status-timing">{task.localQueue ? `账号队列 · 第 ${position}/${total} 位` : <TaskTiming task={task} />}</small>
            {stale && <small className="field-error" role="status">{task.previewMonitoring?.awaitingDecision ? '长时间无更新，等待是否中止' : '预览超过 60 秒未更新'}</small>}</TableCell>
          <TableCell className={stale ? 'field-error' : 'muted'} title={stale ? task.notice : undefined}>{stale ? '预览已停更 · 轮询中' : task.draft ? '低清已就绪' : task.sampling ? terminal || task.cancelState === 'requested' ? '采样已保存' : '采样中' : terminal ? '无采样' : '等待预览'}{task.final ? ' · 成片已就绪' : task.resultVideos?.length ? ' · 有未分类输出' : ''}</TableCell>
          <TableCell><fieldset className="queue-action-fieldset" disabled={batch.busy}><div className="button-row"><Button variant="ghost" size="icon" title="查看预览" aria-label="查看预览" disabled={!draft} onClick={() => onSelect(task)}><FontAwesomeIcon icon={faEye} /></Button>
            {task.localQueue ? <>
              <Button variant="ghost" size="icon" disabled={actionBusy} title={task.localQueue.paused ? '继续排队' : '暂停排队'} aria-label={task.localQueue.paused ? '继续排队' : '暂停排队'} onClick={() => void control(task, task.localQueue?.paused ? 'resume' : 'pause')}><FontAwesomeIcon icon={task.localQueue.paused ? faPlay : faPause} /></Button>
              <Button variant="ghost" size="icon" disabled={actionBusy || position === 1} title="移到队首" aria-label="移到队首" onClick={() => void control(task, 'first')}><FontAwesomeIcon icon={faAnglesUp} /></Button>
              <Button variant="ghost" size="icon" disabled={actionBusy || position === total} title="移到队尾" aria-label="移到队尾" onClick={() => void control(task, 'last')}><FontAwesomeIcon icon={faAnglesDown} /></Button>
              <Button variant="ghost" size="icon" disabled={actionBusy} title="取消本地等待" aria-label="取消本地等待" onClick={() => void control(task, 'cancel')}><FontAwesomeIcon icon={faStop} /></Button>
            </> : <>
            {canResolveTask(task) && <Button variant="ghost" size="icon" title="人工确认远端已取消" aria-label="人工确认远端已取消" disabled={actionBusy} onClick={() => void batch.run([task], 'confirm')}><FontAwesomeIcon icon={faCheck} /></Button>}
            {terminal && queueStatus(task) !== 'cancelled' && task.taskId && <Button variant="ghost" size="icon" title="重新获取平台结果，不重新生成" aria-label="重新获取平台结果，不重新生成" disabled={pending !== null || task.connection === 'connecting'} onClick={() => void refreshResults(task)}><FontAwesomeIcon icon={faRotateRight} spin={pending === task.id} /></Button>}
            <Button variant="ghost" size="icon" title="查看任务诊断日志" aria-label="查看任务诊断日志" disabled={pending !== null} onClick={() => setDiagnosticId(task.id)}><FontAwesomeIcon icon={faFileLines} /></Button>
            {canResolveTask(task) && !task.localReservationReleasedAt &&
              <Button variant="ghost" size="icon" title="手动解除本地占位" aria-label="手动解除本地占位" disabled={pending !== null} onClick={() => void releaseReservation(task)}><FontAwesomeIcon icon={faUnlock} /></Button>}
            <Button variant="ghost" size="icon" title="取消远端任务" aria-label="取消远端任务" disabled={!task.taskId || terminal || pending !== null || task.cancelState === 'requested' || task.cancelState === 'requesting'} onClick={() => void cancel(task)}><FontAwesomeIcon icon={faStop} /></Button>
            <Button variant="ghost" size="icon" title="移除本地监听，不取消远端任务" aria-label="移除本地监听" disabled={pending !== null} onClick={async () => {
              if ((await confirmAction('仅移除本地监听，远端任务将继续运行。确定移除？'))) void onDisconnect(task.id).catch(() => onNotice('移除监听失败'))
            }}><FontAwesomeIcon icon={faPlugCircleXmark} /></Button></>}</div></fieldset></TableCell>
        </TableRow>
      }}</VirtualTableBody></Table>{visible.length === 0 && <div className="queue-empty">{loading ? '正在读取任务' : error ? '任务列表暂不可用' : tasks.length ? '没有符合条件的任务' : '暂无生成任务'}</div>}</div>
    <ListPagination {...paging} disabled={actionBusy} />
  </section>
}
