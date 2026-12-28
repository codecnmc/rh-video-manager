import { BrowserWindow } from 'electron'
import type { PreviewSnapshot } from '../../shared/contracts/preview'
import { isLocalDialog, showLocalDialog } from './local-dialog'

export class TaskStallPrompts {
  private pending: Promise<void> = Promise.resolve()

  confirm(snapshot: PreviewSnapshot, signal: AbortSignal): Promise<boolean> {
    // 多个并发任务逐个询问；排队期间已经恢复或结束的任务不再弹窗。
    const result = this.pending.then(async () => {
      if (signal.aborted) return false
      const parent = BrowserWindow.getAllWindows().find((window) => !window.isDestroyed() && !isLocalDialog(window))
      if (parent?.isMinimized()) parent.restore()
      return showLocalDialog({ ...(parent ? { parent } : {}), signal, title: '任务预览长时间未更新',
        message: '连续 3 分钟未收到新的采样画面或视频结果，正在通过轮询继续查询。\n\n是否请求平台中止该任务？中止是否成功以平台回执为准，未确认前任务可能继续运行和计费，不保证退款。',
        confirmLabel: '请求中止任务', cancelLabel: '继续等待 3 分钟',
        details: [
          { label: '任务 ID', value: snapshot.taskId },
          { label: '最后新画面', value: snapshot.previewMonitoring?.lastMediaAt
            ? new Date(snapshot.previewMonitoring.lastMediaAt).toLocaleString('zh-CN') : '本次监听尚未收到新画面' }
        ], hint: '收到新画面、取得成片或任务结束后，此询问会自动关闭。' })
    })
    this.pending = result.then(() => undefined, () => undefined)
    return result
  }
}
