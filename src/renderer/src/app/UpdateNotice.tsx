import { memo, useState } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faCircleArrowUp, faCircleNotch, faDownload } from '@fortawesome/free-solid-svg-icons'
import { useQuery } from '@tanstack/react-query'
import { desktop, unwrap } from '@/shared/lib/desktop'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { MarkdownPreview } from '@/shared/components/MarkdownPreview'
import type { ReleaseProgress } from '@contracts/updates'

const phaseLabels = { connecting: '正在连接下载服务', downloading: '正在下载', verifying: '正在校验 SHA-256', extracting: '正在解压更新包' }
const mib = (bytes: number) => (bytes / 1024 ** 2).toFixed(2)
const ReleaseNotes = memo(MarkdownPreview)

export function UpdateNotice() {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready'>('idle')
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<ReleaseProgress | null>(null)
  const { data } = useQuery({
    queryKey: ['release-update'],
    queryFn: async () => unwrap(await desktop().checkReleaseUpdate()),
    retry: false, staleTime: Infinity, refetchOnWindowFocus: false
  })
  if (!data?.available) return null
  const ready = status === 'ready'
  const busy = status === 'loading'
  const size = data.size ? mib(data.size) + ' MiB' : '大小未知'
  const transfer = progress?.phase === 'downloading' ? progress : null
  const percent = transfer ? Math.floor(transfer.received / transfer.total * 1000) / 10 : 0
  const phase = progress ? (progress.retrying ? '重试中 · ' : '') + phaseLabels[progress.phase] : '正在检查版本'
  async function update(full = false) {
    if (!data || busy) return
    setError('')
    try {
      if (ready) unwrap(await desktop().restartForUpdate())
      else if (data.installable && !full) {
        setProgress(null)
        setStatus('loading')
        // 监听跟随下载请求，关闭弹窗转入后台时继续接收进度。
        const unsubscribe = desktop().onReleaseProgress(setProgress)
        try { unwrap(await desktop().prepareReleaseUpdate(data.latestVersion)) }
        finally { unsubscribe() }
        setStatus('ready')
      } else unwrap(await desktop().openReleaseDownloads())
    } catch (failure) {
      if (!ready) setStatus('idle')
      setError(failure instanceof Error ? failure.message : '更新失败')
    }
  }
  return <>
    <Button variant="unstyled" className="window-update" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <FontAwesomeIcon icon={faCircleArrowUp} />{ready ? '更新就绪' : busy ? transfer ? '下载 ' + percent + '%' : phase : error ? '更新失败' : '更新'}
    </Button>
    {open && <Dialog title={'发现新版本 ' + data.latestVersion} className="update-notice" onClose={() => setOpen(false)}>
      <div className="update-summary"><span>当前版本 v{data.currentVersion}</span><strong>{data.incremental ? '增量包' : data.size ? '完整包' : '未找到安装包'} · {size}</strong></div>
      <h3>更新内容</h3>
      <div className="release-notes"><ReleaseNotes markdown={data.notes || '请查看发布页面'} /></div>
      {busy && <div className="update-progress">
        <div role="status"><FontAwesomeIcon icon={faCircleNotch} spin /> {phase}</div>
        {transfer && <>
          <span>{mib(transfer.received)} / {mib(transfer.total)} MiB · {percent}%</span>
          <progress aria-label="更新包下载进度" max={transfer.total} value={transfer.received} />
        </>}
      </div>}
      {ready && <p>校验完成。请先保存工作。点击后，助手会在工作台正常退出后解压、安装并自动重启。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        {error && data.installable && !ready && <Button variant="ghost" onClick={() => void update(true)}>前往发布页面</Button>}
        <Button variant="outline" onClick={() => setOpen(false)}>{busy ? '转入后台' : '稍后再说'}</Button>
        <Button disabled={busy} onClick={() => void update()}><FontAwesomeIcon icon={faDownload} />
          {ready ? '重启并更新' : busy ? transfer ? '下载中' : '处理中' : data.installable ? error ? '重试更新' : '下载更新' : '前往发布页面'}
        </Button>
      </div>
    </Dialog>}
  </>
}
