import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, open, readFile, readdir, realpath, rename } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { DatabaseSync } from 'node:sqlite'
import { recoverDirectory, writableDirectory } from './startup-directory'

const locationSchema = z.object({ directory: z.string(), pending: z.string().nullable() })
// 启动指针留在固定配置位置，单实例锁也始终使用该位置；业务数据可以换盘。
let pointerFile = ''
let current = { directory: '', pending: null as string | null }
let locationError = ''
const businessDirectories = ['database', 'assets', 'sampling', 'production-staging', 'extensions', 'extension-data', 'logs']
async function persist(): Promise<void> {
  const temporary = `${pointerFile}.${randomUUID()}.tmp`
  const file = await open(temporary, 'wx', 0o600)
  try { await file.writeFile(JSON.stringify(current)); await file.sync() } finally { await file.close() }
  await rename(temporary, pointerFile)
}
async function digest(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
async function verify(source: string, target: string): Promise<void> {
  for (const item of await readdir(source, { withFileTypes: true })) {
    if (item.isSymbolicLink()) throw new Error('数据目录包含链接，无法自动迁移')
    const from = join(source, item.name), to = join(target, item.name)
    if (item.isDirectory()) await verify(from, to)
    else if (!item.isFile() || await digest(from) !== await digest(to)) throw new Error('数据目录复制校验失败')
  }
}
async function existingDataDirectory(directory: string): Promise<string> {
  const path = await writableDirectory(directory)
  const folder = join(path, 'database')
  const file = join(folder, 'workbench.sqlite')
  if (!(await lstat(folder)).isDirectory() || !(await lstat(file)).isFile()) throw new Error('缺少工作台数据库')
  await writableDirectory(folder)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.prepare('SELECT revision FROM workspace_meta LIMIT 1').get()
    db.prepare('SELECT id FROM projects LIMIT 1').get()
  } finally { db.close() }
  return path
}

export async function activateDataLocation(base: string): Promise<void> {
  await mkdir(base, { recursive: true })
  pointerFile = join(base, 'data-location.json')
  current = { directory: base, pending: null }
  let hasPointer = true
  try { current = locationSchema.parse(JSON.parse(await readFile(pointerFile, 'utf8'))) }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw new Error('数据位置配置不可读取')
    hasPointer = false
  }
  // 自定义目录丢失时先定位原库，防止创建空库或把空目录当成迁移源。
  if (hasPointer) {
    try { await existingDataDirectory(current.directory) }
    catch {
      await recoverDirectory('数据目录', current.directory, '请选择包含 database\\workbench.sqlite 的原工作台数据目录。',
        existingDataDirectory, async (directory) => {
          const previous = current
          current = { directory, pending: null }
          try { await persist() } catch (error) { current = previous; throw error }
        })
    }
  }
  if (current.pending && !isAbsolute(current.pending)) throw new Error('数据目录必须是绝对路径')
  if (current.pending) {
    const destination = current.pending
    try {
      await verifyNoLinks(destination)
      // 只复制明确的业务目录，原始数据保留；数据库在上次进程关闭后复制，包含 WAL。
      for (const name of businessDirectories) {
        const source = join(current.directory, name)
        try { await lstat(source) } catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue; throw error }
        await verifyNoLinks(source)
        await cp(source, join(destination, name), { recursive: true, force: true, dereference: false })
        await verify(source, join(destination, name))
      }
      const previous = current
      current = { directory: destination, pending: null }
      try { await persist() } catch (error) { current = previous; throw error }
    } catch {
      // 失败时重新打开初始化窗口，让用户重试或保留原目录；不要求手动编辑指针。
      locationError = '数据复制或校验未完成，仍保留原目录。请检查磁盘空间与权限后重试，或选择保留当前目录。'
    }
  }
  app.setPath('userData', current.directory)
}
async function verifyNoLinks(path: string): Promise<void> {
  const info = await lstat(path)
  if (info.isSymbolicLink()) throw new Error('数据目录包含链接，无法自动迁移')
  if (info.isDirectory()) for (const entry of await readdir(path)) await verifyNoLinks(join(path, entry))
}
export function dataLocation() { return { ...current, error: locationError } }
export async function cancelInitialDataLocation(): Promise<void> {
  const previous = current
  current = { ...current, pending: null }
  try { await persist(); locationError = '' } catch (error) { current = previous; throw error }
}
export async function planInitialDataLocation(parent: string): Promise<string> {
  if (current.pending) throw new Error('已有待切换的数据位置，请先完成初始化并重启')
  const destination = resolve(await realpath(parent), `羊驼AI影视-${randomUUID().slice(0, 8)}`)
  const child = relative(await realpath(current.directory), destination)
  if (!child || child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)) throw new Error('请选择当前数据目录之外的位置')
  await mkdir(destination, { recursive: false })
  const file = await open(join(destination, '.workbench-data'), 'wx', 0o600)
  await file.close()
  const previous = current
  current = { ...current, pending: destination }
  try { await persist() } catch (error) { current = previous; throw error }
  return destination
}
