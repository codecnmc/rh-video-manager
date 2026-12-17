import { app } from 'electron'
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

export async function prepareDesktopRelease(version: unknown) {
  if (preparing || staged) throw new Error('更新已在准备中或已就绪')
  preparing = true
  let directory: string | undefined
  try {
    // 重新读取官方元数据，渲染进程只能指定已展示的版本，不能指定地址或校验值。
    const { info, patch } = await resolveRelease(app.getVersion(), fetch, await installedBase())
    if (version !== info.latestVersion || !patch?.digest) throw new Error('版本已变化，请重新检查更新')
    const response = await fetch(releasesUrl + '/download/' + info.latestVersion + '/' + patch.name, {
      signal: AbortSignal.timeout(300_000)
    })
    if (!response.ok || !response.body) throw new Error('下载失败')
    directory = await mkdtemp(join(dirname(process.execPath), '.workbench-update-'))
    const file = await open(join(directory, 'update.zip'), 'wx')
    const hash = createHash('sha256')
    let size = 0
    try {
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > patch.size) { await reader.cancel(); throw new Error('下载超出预期') }
        hash.update(value)
        await file.writeFile(value)
      }
    } finally { await file.close() }
    const digest = hash.digest('hex')
    if (size !== patch.size || 'sha256:' + digest !== patch.digest) throw new Error('更新校验失败')
    await startInstaller(directory, digest)
    staged = directory
  } catch {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
    throw new Error('更新准备失败，请检查网络、程序目录写权限及 PowerShell，或下载完整包')
  } finally { preparing = false }
}

async function startInstaller(directory: string, digest: string) {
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
      if (output.trim() !== 'ready') return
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
