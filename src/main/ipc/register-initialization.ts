import { app, dialog, type BrowserWindow } from 'electron'
import type { DesktopHandle } from './handle'
import type { InitializationService } from '../application/initialization-service'
import { initializeSourceSchema, initializeIntegrationsSchema, completeInitializationSchema } from '../../shared/contracts/initialization'
import { dataLocation, planInitialDataLocation, cancelInitialDataLocation } from '../bootstrap/data-location'
import { createWindow } from '../bootstrap/create-window'
import { canRestartApplication, requestApplicationRestart } from '../bootstrap/development-restart'

export function registerInitialization(handle: DesktopHandle, initialization: InitializationService): void {
  handle('initialization:status', async () => initialization.status())
  handle('initialization:source', async (input) => initialization.source(initializeSourceSchema.parse(input)))
  handle('initialization:integrations', async (input) => initialization.install(initializeIntegrationsSchema.parse(input)))
  handle('initialization:choose-directory', async (_input, window) => {
    if (!(await initialization.status()).required) throw new Error('仅首次初始化可选择数据目录')
    const selected = await dialog.showOpenDialog(window, { title: '选择默认数据位置（将创建独立子目录）', properties: ['openDirectory', 'createDirectory'] })
    if (selected.canceled || !selected.filePaths[0]) return null
    return planInitialDataLocation(selected.filePaths[0])
  })
  handle('initialization:cancel-directory', async () => {
    if (!(await initialization.status()).required) throw new Error('仅首次初始化可取消待切换的数据目录')
    await cancelInitialDataLocation()
  })
  handle('initialization:complete', async (input, window) => {
    const parsed = completeInitializationSchema.parse(input)
    if (dataLocation().pending && !canRestartApplication()) throw new Error('当前开发启动方式不支持自动重启，请使用 pnpm dev 启动，或保留当前数据目录后进入工作台')
    await initialization.complete(parsed.sidebarModules)
    if (dataLocation().pending) {
      // 退出后再复制已关闭的数据库，下一次启动校验完成才进入主窗口。
      await requestApplicationRestart()
      app.quit()
      return
    }
    let mainWindow: BrowserWindow | undefined
    try { await createWindow({ onCreated: (created) => { mainWindow = created } }) }
    catch { mainWindow?.destroy(); throw new Error('配置已保存，主窗口未能打开，请退出软件后重新启动') }
    window.destroy()
  })
}
