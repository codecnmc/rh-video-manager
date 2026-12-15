import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, unlink, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const requestedProfile = process.argv.find((argument) => argument.startsWith('--profile='))?.slice('--profile='.length)
if (requestedProfile && !/^empty-[a-f0-9-]{36}$/.test(requestedProfile)) throw new Error('Only an empty test profile can be resumed')
// 全空测试只在首次启动生成 profile；应用请求重启时保持同一个 profile。
const profile = requestedProfile ?? (process.argv.includes('--empty') ? `empty-${randomUUID()}` : process.env.WORKBENCH_DATA_PROFILE)
if (profile) console.log(`Test profile: ${profile}`)
const controlDirectory = await mkdtemp(join(tmpdir(), 'ai-video-workbench-dev-'))
const restartFile = join(controlDirectory, 'restart.request')
try {
  while (true) {
    const code = await new Promise((resolveResult, reject) => {
      const child = spawn(process.execPath, [join(root, 'node_modules/electron-vite/bin/electron-vite.js'), 'dev', '--watch'], {
        cwd: root, windowsHide: true, stdio: 'inherit', env: { ...process.env,
          ...(profile ? { WORKBENCH_DATA_PROFILE: profile } : {}), WORKBENCH_DEV_RESTART_FILE: restartFile }
      })
      child.once('error', reject)
      child.once('close', (exitCode) => resolveResult(exitCode ?? 1))
    })
    let restart = false
    try { restart = await readFile(restartFile, 'utf8') === 'restart'; await unlink(restartFile) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (!restart) { process.exitCode = code; break }
    console.log('Restarting development app with the same data profile...')
  }
} finally {
  // 仅清理本次创建的信号文件和空临时目录，不递归删除任何目录。
  await unlink(restartFile).catch(() => {})
  await rmdir(controlDirectory).catch(() => {})
}
