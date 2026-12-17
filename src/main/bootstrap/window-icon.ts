import { app, nativeImage, type BrowserWindow } from 'electron'
import { join } from 'node:path'

export const appUserModelId = app.isPackaged ? 'local.ai-video-workbench' : 'local.ai-video-workbench.dev'

export function applyWindowIcon(window: BrowserWindow) {
  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  const icon = nativeImage.createFromPath(join(resources, 'alpaca.png'))
  if (!icon.isEmpty()) window.setIcon(icon.resize({ width: 256, height: 256, quality: 'best' }))
  if (process.platform !== 'win32') return
  // 首个窗口也可能是独立对话框。分组和重新启动属性必须在 Windows 首次显示窗口前一致。
  window.setAppDetails({
    appId: appUserModelId,
    appIconPath: app.isPackaged ? process.execPath : join(resources, 'alpaca.ico'),
    appIconIndex: 0,
    relaunchCommand: app.isPackaged ? '"' + process.execPath + '"' : '"' + process.execPath + '" "' + app.getAppPath() + '"',
    relaunchDisplayName: '羊驼AI影视'
  })
}
