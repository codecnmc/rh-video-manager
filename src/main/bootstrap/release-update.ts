import { app, net } from 'electron'
import type { ReleaseProgress } from '../../shared/contracts/updates'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { checkReleaseUpdate, releasesUrl, resolveRelease } from '../modules/updates'

async function installedBase() {
  if (!app.isPackaged || process.platform !== 'win32' || basename(process.execPath) !== '羊驼AI影视.exe') return
  const value = await readFile(join(process.resourcesPath, 'update-base.txt'), 'utf8').catch(() => '')
  return /^[a-f0-9]{64}$/.test(value) ? value : undefined
}

export async function checkDesktopRelease() {
  return checkReleaseUpdate(app.getVersion(), fetch, await installedBase())
}

let preparing = false
let staged: string | undefined

type Report = (progress: ReleaseProgress) => void

class TransferError extends Error {}

async function download(url: string, path: string, total: number, retrying: boolean, report: Report) {
  const controller = new AbortController()
  const timeout = () => controller.abort()
  let timer = setTimeout(timeout, 30_000)
  let received = 0
  let lastReport = 0
  const hash = createHash('sha256')
  report({ phase: 'connecting', received, total, retrying })
  try {
    // 首次无响应或传输中断时，改走 Chromium 的系统网络配置，重新下载并独立校验。
    const options = { signal: controller.signal, credentials: 'omit' as const }
    const response = await (retrying ? net.fetch(url, options) : fetch(url, options))
      .catch(() => { throw new TransferError() })
    if (!response.ok || !response.body) throw new TransferError()
    const reader = response.body.getReader()
    const file = await open(path, 'wx')
    try {
      for (;;) {
        const { done, value } = await reader.read().catch(() => { throw new TransferError() })
        if (done) break
        if (!value.length) continue
        clearTimeout(timer)
        if (received + value.length > total) throw new TransferError()
        await file.writeFile(value)
        hash.update(value)
        received += value.length
        const now = Date.now()
        if (now - lastReport >= 120 || received === total) {
          report({ phase: 'downloading', received, total, retrying })
          lastReport = now
        }
        timer = setTimeout(timeout, 30_000)
      }
    } finally { await file.close() }
    if (received !== total) throw new TransferError()
    return hash.digest('hex')
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export async function prepareDesktopRelease(version: unknown, report: Report) {
  if (preparing || staged) throw new Error('更新已在准备中或已就绪')
  preparing = true
  let directory: string | undefined
  let failure = '无法获取最新版本信息，请检查网络后重试'
  try {
    // 重新读取官方元数据，渲染进程只能指定已展示的版本，不能指定地址或校验值。
    const { info, patch } = await resolveRelease(app.getVersion(), fetch, await installedBase())
    failure = '版本已变化，请重新检查更新'
    if (version !== info.latestVersion || !patch?.digest) throw new Error(failure)
    const url = releasesUrl + '/download/' + info.latestVersion + '/' + patch.name
    failure = '无法写入更新包，请检查程序目录权限和磁盘空间'
    directory = await mkdtemp(join(dirname(process.execPath), '.workbench-update-'))
    const path = join(directory, 'update.zip')
    let digest: string
    try {
      digest = await download(url, path, patch.size, false, report)
    } catch (error) {
      if (!(error instanceof TransferError)) throw error
      await rm(path, { force: true })
      digest = await download(url, path, patch.size, true, report)
    }
    const complete = { received: patch.size, total: patch.size, retrying: false }
    report({ phase: 'verifying', ...complete })
    failure = '更新包 SHA-256 校验失败，请重新下载'
    if ('sha256:' + digest !== patch.digest) throw new Error(failure)
    failure = '更新助手未能完成校验或解压，请检查 PowerShell、程序目录权限和剩余空间'
    await startInstaller(directory, digest, () => report({ phase: 'extracting', ...complete }))
    staged = directory
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
    throw new Error(error instanceof TransferError ? '下载中断或连续 30 秒未收到数据，已重试一次。请检查网络后重试，或前往发布页面下载完整包。' : failure)
  } finally { preparing = false }
}

async function startInstaller(directory: string, digest: string, extracting: () => void) {
  const script = await readFile(join(app.getAppPath(), 'resources', 'apply-core.ps1'), 'utf8')
  const powershell = join(process.env.SystemRoot ?? 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  await new Promise<void>((resolve, reject) => {
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, detached: true, stdio: ['ignore', 'pipe', 'ignore'], cwd: dirname(directory),
      env: { ...process.env, WORKBENCH_UPDATE_STAGE: directory, WORKBENCH_UPDATE_HASH: digest,
        WORKBENCH_UPDATE_PID: String(process.pid), WORKBENCH_UPDATE_EXE: basename(process.execPath) }
    })
    const timer = setTimeout(() => { child.kill(); reject(new Error('更新准备超时')) }, 90_000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', () => {
      clearTimeout(timer)
      if (staged === directory) staged = undefined
      reject(new Error('更新助手退出'))
    })
    let output = ''
    child.stdout.on('data', chunk => {
      output += String(chunk)
      const lines = output.split('\n')
      output = lines.pop() ?? ''
      if (lines.some((line) => line.trim() === 'extracting')) extracting()
      if (!lines.some((line) => line.trim() === 'ready')) return
      clearTimeout(timer)
      child.stdout.destroy()
      child.unref()
      resolve()
    })
  })
}

export function restartForUpdate() {
  const directory = staged
  if (!directory) throw new Error('请重新下载更新')
  // 退出被任务或未保存对话框阻止时，助手继续等待正常退出。
  app.once('quit', () => {
    if (staged === directory) writeFileSync(join(directory, 'install'), '1')
  })
  app.quit()
}
