import { app, net } from 'electron'
import type { ReleaseProgress } from '../../shared/contracts/updates'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, writeFileSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises'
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
class InstallerError extends Error {}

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

async function restoreCachedUpdate(cache: string, target: string, size: number, digest: string) {
  const file = await lstat(cache).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!file?.isFile() || file.size !== size) return false
  // 校验实际交给助手的独立副本，旧版同名附件被替换时重新下载。
  await copyFile(cache, target)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(target)) hash.update(chunk)
  if ('sha256:' + hash.digest('hex') === digest) return true
  await rm(target)
  return false
}

export async function prepareDesktopRelease(version: unknown, report: Report) {
  if (preparing || staged) throw new Error('更新已在准备中或已就绪')
  preparing = true
  let directory: string | undefined
  let failure = '无法获取最新版本信息，请检查网络后重试'
  try {
    // 重新读取官方元数据，渲染进程只能指定已展示的版本，不能指定地址或校验值。
    const { info, installer } = await resolveRelease(app.getVersion(), fetch, await installedBase())
    failure = '版本已变化，请重新检查更新'
    if (version !== info.latestVersion || !installer?.digest) throw new Error(failure)
    const url = releasesUrl + '/download/' + info.latestVersion + '/' + installer.name
    failure = '无法写入更新包，请检查程序目录权限和磁盘空间'
    directory = await mkdtemp(join(dirname(process.execPath), '.wb-'))
    const path = join(directory, 'update.zip')
    const cacheDir = join(dirname(process.execPath), 'update-cache')
    const cache = join(cacheDir, installer.name)
    const digest = installer.digest.slice(7)
    const complete = { received: installer.size, total: installer.size, retrying: false }
    report({ phase: 'verifying', ...complete })
    if (!await restoreCachedUpdate(cache, path, installer.size, installer.digest)) {
      let actual: string
      try {
        actual = await download(url, path, installer.size, false, report)
      } catch (error) {
        if (!(error instanceof TransferError)) throw error
        await rm(path, { force: true })
        actual = await download(url, path, installer.size, true, report)
      }
      report({ phase: 'verifying', ...complete })
      if (actual !== digest) throw new InstallerError('更新包 SHA-256 校验失败，请重新下载')
      // 缓存失败仍可使用已校验的临时包完成本次安装。
      try {
        await mkdir(cacheDir, { recursive: true })
        const temporary = join(directory, 'verified.zip')
        await copyFile(path, temporary)
        await rename(temporary, cache)
      } catch { /* 保留临时包继续安装 */ }
    }
    failure = '无法复制 WorkbenchUpdater.exe，请检查程序文件及目录写入权限'
    await copyFile(join(process.resourcesPath, 'app.asar.unpacked/out/main/WorkbenchUpdater.exe'), join(directory, 'WorkbenchUpdater.exe'))
    await startInstaller(directory, digest, info.incremental)
    staged = directory
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
    if (error instanceof InstallerError) throw error
    throw new Error(error instanceof TransferError ? '下载中断或连续 30 秒未收到数据，已重试一次。请检查网络后重试，或前往发布页面下载完整包。' : failure)
  } finally { preparing = false }
}

async function startInstaller(directory: string, digest: string, incremental: boolean) {
  const child = spawn(join(directory, 'WorkbenchUpdater.exe'), [String(process.pid), digest, incremental ? 'core' : 'full'], {
    cwd: directory, windowsHide: true, detached: true, stdio: 'ignore'
  })
  let failure = ''
  child.once('error', (error: NodeJS.ErrnoException) => { failure = error.code ?? '启动失败' })
  child.once('exit', (code) => {
    failure = '退出码 ' + code
    if (staged === directory) staged = undefined
  })
  // 助手持有主进程句柄后才允许退出，避免 PID 被复用。
  for (let i = 0; i < 150 && !failure; i++) {
    if (await lstat(join(directory, 'ready')).catch(() => false)) {
      child.unref()
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (!failure) child.kill()
  throw new InstallerError('更新助手未就绪（' + (failure || '启动超时') + '），请检查 .NET Framework 和程序目录权限')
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
