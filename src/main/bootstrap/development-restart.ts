import { app } from 'electron'
import { writeFile } from 'node:fs/promises'

export function canRestartApplication(): boolean {
  return app.isPackaged || !process.env.ELECTRON_RENDERER_URL || Boolean(process.env.WORKBENCH_DEV_RESTART_FILE)
}

export async function requestApplicationRestart(): Promise<void> {
  if (app.isPackaged || !process.env.ELECTRON_RENDERER_URL) { app.relaunch(); return }
  const restartFile = process.env.WORKBENCH_DEV_RESTART_FILE
  if (!restartFile) throw new Error('当前开发启动方式不支持自动重启，请使用 pnpm dev 或 pnpm dev:empty 启动')
  // electron-vite 会随 Electron 退出；交给外层启动器重启界面服务，并保留当前数据 profile。
  await writeFile(restartFile, 'restart', { flag: 'wx', mode: 0o600 })
}
