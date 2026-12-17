import { useState } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faCircleArrowUp, faDownload } from '@fortawesome/free-solid-svg-icons'
import { useQuery } from '@tanstack/react-query'
import { desktop, unwrap } from '@/shared/lib/desktop'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'


export function UpdateNotice() {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready'>('idle')
  const [error, setError] = useState('')
  const { data } = useQuery({
    queryKey: ['release-update'],
    queryFn: async () => unwrap(await desktop().checkReleaseUpdate()),
    retry: false, staleTime: Infinity, refetchOnWindowFocus: false
  })
  if (!data?.available) return null
  const ready = status === 'ready'
  const busy = status === 'loading'
  const size = data.size ? (data.size / 1024 ** 2).toFixed(2) + ' MiB' : '大小未知'
  async function update() {
    if (!data || busy) return
    setError('')
    try {
      if (ready) unwrap(await desktop().restartForUpdate())
      else if (data.incremental) {
        setStatus('loading')
        unwrap(await desktop().prepareReleaseUpdate(data.latestVersion))
        setStatus('ready')
      } else unwrap(await desktop().openReleaseDownloads())
    } catch (failure) {
      if (!ready) setStatus('idle')
      setError(failure instanceof Error ? failure.message : '更新失败')
    }
  }
  return <>
    <Button variant="unstyled" className="window-update" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <FontAwesomeIcon icon={faCircleArrowUp} />{ready ? '更新就绪' : busy ? '下载中' : '更新'}
    </Button>
    {open && <Dialog title={'发现新版本 ' + data.latestVersion} className="update-notice" onClose={() => setOpen(false)}>
      <div className="update-summary"><span>当前版本 v{data.currentVersion}</span><strong>{data.incremental ? '增量包' : '完整包'} · {size}</strong></div>
      <h3>更新内容</h3>
      <div className="release-notes">{data.notes || '请查看发布页面'}</div>
      {busy && <div className="update-progress" role="status">正在下载并校验<progress /></div>}
      {ready && <p>校验完成。点击重启后将在应用正常退出时安装，请先保存工作。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <Button variant="outline" onClick={() => setOpen(false)}>{busy ? '后台下载' : '稍后再说'}</Button>
        <Button disabled={busy} onClick={() => void update()}><FontAwesomeIcon icon={faDownload} />
          {ready ? '重启并更新' : busy ? '准备中' : data.incremental ? '下载更新' : '前往发布页面'}
        </Button>
      </div>
    </Dialog>}
  </>
}
