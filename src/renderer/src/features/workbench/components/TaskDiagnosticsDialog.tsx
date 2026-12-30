import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { PreviewSnapshot } from '@contracts/preview'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { desktop, unwrap } from '@/shared/lib/desktop'

export function TaskDiagnosticsDialog({ task, onClose }: { task: PreviewSnapshot; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const log = useQuery({
    queryKey: ['task-diagnostics', task.id],
    queryFn: async () => unwrap(await desktop().readTaskDiagnostics(task.id)),
    retry: false, gcTime: 0
  })
  async function perform(action: 'export' | 'check') {
    setBusy(true)
    setMessage('')
    try {
      if (action === 'check') {
        unwrap(await desktop().recheckWorkflow(task.id))
        setMessage('当前线上工作流已通过原任务参数校验，未提交生成。')
      } else if (unwrap(await desktop().exportTaskDiagnostics(task.id))) {
        setMessage('任务诊断日志已导出')
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '操作失败')
    } finally {
      setBusy(false)
    }
  }
  return <Dialog title="任务诊断日志" className="task-diagnostics" onClose={onClose}>
    <strong>{task.stage}</strong>
    <p className="muted">任务 {task.taskId || task.id} · 工作流 {task.workflowId}</p>
    {task.notice && <p className="inline-warning">{task.notice}</p>}
    {log.error && <p className="field-error">{log.error.message}</p>}
    {log.data?.includes('"historicalEventsAvailable":false') && <p>历史事件不可用，以下为当前任务快照。</p>}
    <pre tabIndex={0}>{log.isPending ? '正在读取日志…' : log.data}</pre>
    {message && <p role="status">{message}</p>}
    <div className="button-row">
      <Button variant="outline" disabled={log.isFetching} onClick={() => void log.refetch()}>刷新日志</Button>
      <Button variant="outline" disabled={busy} onClick={() => void perform('export')}>导出日志</Button>
      {task.provider === 'runninghub' && !task.taskId && task.remoteStatus === 'failed' &&
        <Button disabled={busy} onClick={() => void perform('check')}>重新校验工作流</Button>}
    </div>
  </Dialog>
}
