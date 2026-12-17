import { app, BrowserWindow, Menu, protocol, Tray } from 'electron'
import { showLocalDialog } from './bootstrap/local-dialog'
import { startupFailureDialog } from './bootstrap/startup-failure-dialog'
import { createWindow } from './bootstrap/create-window'
import { initializeWorkbench } from './bootstrap/workbench'
import { join } from 'node:path'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dataProfileDirectory } from './bootstrap/data-profile'
import { activateDataLocation } from './bootstrap/data-location'
import { StartupCancelled } from './bootstrap/startup-directory'

let tray: Tray | undefined
let startupConfigurationError = false
let startupFailed = false
let startupStage = 'configuration'

// 品牌改名不迁移数据，继续使用原目录中的项目、加密账号和偏好。
try {
  const metadata: unknown = app.isPackaged ? JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8'))
    : process.env.WORKBENCH_DATA_PROFILE ? { workbenchDataProfile: process.env.WORKBENCH_DATA_PROFILE } : {}
  app.setPath('userData', dataProfileDirectory(app.getPath('appData'), metadata))
} catch {
  startupConfigurationError = true
}
app.setName('羊驼AI影视')
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'local.ai-video-workbench' : 'local.ai-video-workbench.dev')
protocol.registerSchemesAsPrivileged([{ scheme: 'workbench-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }])

// 同一数据目录只允许一个写入进程，尤其不能在迁移素材时启动第二个旧路径写入者。
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  })
  app.whenReady().then(async () => {
    if (startupConfigurationError) throw new Error('打包数据配置不可读取')
    await activateDataLocation(app.getPath('userData'))
    startupStage = 'workbench'
    const initializationRequired = await initializeWorkbench()
    startupStage = 'renderer'
    await createWindow(initializationRequired ? { initialization: true } : undefined)
    startupStage = 'tray'
    tray = new Tray(join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'), 'alpaca.png'))
    const showWindow = () => {
      const window = BrowserWindow.getAllWindows()[0]
      if (!window) return
      if (window.isMinimized()) window.restore()
      window.show()
      window.focus()
    }
    tray.setToolTip('羊驼AI影视')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: showWindow },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() }
    ]))
    tray.on('double-click', showWindow)
  }).catch(async (error: unknown) => {
    if (error instanceof StartupCancelled) { app.exit(0); return }
    startupFailed = true
    // 加载失败的空白窗口不能继续承载业务操作或遮挡诊断窗口。
    for (const window of BrowserWindow.getAllWindows()) window.destroy()
    const directory = join(app.getPath('userData'), 'logs')
    let logged = false
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'INITIALIZATION_FAILED'
    try {
      mkdirSync(directory, { recursive: true })
      // 不记录异常正文或堆栈，避免远端响应中的凭据、签名地址进入日志。
      appendFileSync(join(directory, 'startup.log'), `${new Date().toISOString()} ${startupStage} ${code}\n`, 'utf8')
      logged = true
    } catch { /* 日志目录不可写时仍给出可见提示。 */ }
    // 只展示可控的本地故障说明，不将未知异常正文（可能含凭据）带入日志或对话框。
    const databaseVersions = error instanceof Error && 'databaseVersion' in error && 'supportedVersion' in error &&
      Number.isSafeInteger(error.databaseVersion) && Number.isSafeInteger(error.supportedVersion)
      ? `当前数据版本：${error.databaseVersion}；此程序支持到：${error.supportedVersion}。\n\n` : ''
    const explanation = code === 'GENERATION_SNAPSHOT_INVALID'
      ? '当前版本无法读取已保存的视频任务。请使用创建这些任务的版本或更新版本打开。若已是最新版，请保留数据库并核对任务记录。'
      : code === 'DATABASE_VERSION_TOO_NEW'
      ? `${databaseVersions}此旧版程序无法读取新版工作台的数据。请退出后使用升级这些数据的版本或更新版本，并完整解压软件包。\n\n素材目录迁移不会降低数据库版本。请勿修改数据库版本号；如需回退，请先保留当前数据，再使用升级前的独立备份。`
      : code === 'DATABASE_BACKUP_FAILED'
        ? '数据库升级前的安全备份未能完成，已停止升级。请检查数据目录所在磁盘的剩余空间和写入权限后重试。'
      : startupConfigurationError ? '无法读取打包数据配置，请重新解压完整的软件压缩包。'
      : startupStage === 'renderer' && code === 'ERR_CONNECTION_REFUSED'
        ? '未能连接本地界面服务。\n\n请重新运行 pnpm dev，再打开工作台。此错误不代表素材目录迁移失败。'
        : startupStage === 'renderer' ? '主界面加载失败，请检查软件文件是否完整。'
          : '工作台初始化未完成，请检查磁盘空间、数据目录权限及软件文件是否完整。'
    await showLocalDialog(startupFailureDialog(explanation, logged))
    app.exit(1)
  })
}

app.on('window-all-closed', () => {
  if (startupFailed) return
  app.quit()
})

app.on('will-quit', () => {
  tray?.destroy()
  tray = undefined
})
