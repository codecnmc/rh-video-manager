import { build, Platform, Arch } from 'electron-builder'
import { createRequire } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readdir, rename, writeFile, stat, readFile } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mode = process.argv[2]
const incrementalOnly = process.argv.includes('--incremental-only')
if (incrementalOnly && mode !== 'release') throw new Error('Incremental-only requires release mode')
if (!['empty', 'current', 'release'].includes(mode)) throw new Error('Usage: node scripts/package-win.mjs empty|current|release')
const metadataSource = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
if (mode === 'release' && !/^\d+\.\d+\.\d+$/.test(metadataSource.version)) throw new Error('Release requires a stable X.Y.Z version')
const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('electron-builder'))
const libraryRequire = createRequire(builderRequire.resolve('app-builder-lib'))
const { getPath7za } = libraryRequire('./toolsets/7zip')
const path7za = await getPath7za()
const id = randomUUID()
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const name = mode === 'release' ? `rh-video-manager-${metadataSource.version}-win-x64`
  : `ai-video-workbench-${mode === 'current' ? 'current-data' : 'empty'}-${stamp}`
// 正式版本使用固定 profile，升级不创建随机空白目录；打包不读取或复制用户数据。
const profile = mode === 'empty' ? `empty-${id}` : 'current'
const output = join(root, 'release', name)
await mkdir(output, { recursive: true })
await build({
  publish: 'never',
  targets: Platform.WINDOWS.createTarget(['dir'], Arch.x64),
  config: {
    directories: { output },
    extraMetadata: { workbenchDataProfile: profile }
  }
})
const unpacked = join(output, 'win-unpacked')
const { extractFile } = libraryRequire('@electron/asar')
const metadata = JSON.parse(extractFile(join(unpacked, 'resources/app.asar'), 'package.json').toString('utf8'))
if (metadata.workbenchDataProfile !== profile) throw new Error('Packaged data profile mismatch')
for (const file of ['羊驼AI影视.exe', 'resources/app.asar.unpacked/out/main/extension-host.js',
  'resources/app.asar.unpacked/out/main/WorkbenchUpdater.exe',
  'resources/alpaca.ico', 'resources/alpaca.png',
  'resources/initialization/sample-draft.json', 'resources/initialization/sample-references.json',
  'resources/initialization/sample-reference-1.png', 'resources/initialization/sample-reference-2.png',
  'resources/media-engine/win32-x64/ffmpeg.exe', 'resources/media-engine/win32-x64/ffprobe.exe',
  'resources/LICENSE', 'resources/notices/media-engine.md',
  'resources/media-engine/win32-x64/FFMPEG-LICENSE.txt', 'resources/media-engine/win32-x64/manifest.json',
  ...['workbench-storyboard', 'workbench-h3-prompts', 'workbench-editing', 'workbench-mcp', 'jianying-draft-editor']
    .map(skill => 'resources/app.asar.unpacked/resources/skills/' + skill + '/SKILL.md')]) {
  if (!(await stat(join(unpacked, file))).isFile()) throw new Error(`Missing packaged resource: ${file}`)
}
const note = mode === 'release'
  ? 'Windows x64 正式发行配置：不包含用户数据、API Key、插件或模型。数据默认使用目录 %APPDATA%\\AI 视频工作台，升级沿用同一 Windows 用户的数据。首次使用请按「新手初始化帮助」配置生成服务和数据目录，完成后可在默认项目中试用示例草稿。已有数据不会因解压新版而自动清空。请先保存并备份，再退出旧版，将完整发行包解压到新目录，不同时启动共享数据目录的新旧版。跨电脑请使用加密迁移，不直接复制加密账号数据库。'
  : mode === 'current'
  ? '本机现有数据调试版：直接使用 %APPDATA%\\AI 视频工作台。保留现有项目、素材位置、账号加密 Key 和 MCP 配置。不会把数据或 Key 复制进 ZIP；仅适用于当前 Windows 用户和电脑。修改会写入原数据。请先关闭开发版，再运行本包，避免单实例冲突和 MCP 5189 端口冲突。MCP 授权仍由软件设置控制，不会扩大授权。'
  : `空白配置版：使用独立数据目录 %APPDATA%\\AI 视频工作台 profiles\\empty-${id}。不读取现有项目、账号或 MCP 配置。每次重新打包生成新的空白配置；同一包再次运行保留本包使用记录。MCP 首次需手动配置授权，固定 5189 端口不能与现有数据版同时使用。`
await writeFile(join(unpacked, '使用说明.txt'), `${note}\r\n\r\n请完整解压后运行 羊驼AI影视.exe，不要只复制 EXE。\r\n新版可能升级共享数据库，升级后旧版不一定能打开同一份数据；移动素材目录不会改变这一限制。数据库结构升级前会在数据目录的 database/backups 中保存一致性备份，备份失败则停止升级。请保留当前数据和素材，不要手工降低数据库版本号，也不要直接用旧备份覆盖当前数据；旧备份不包含后续修改和素材文件。\r\n公开分发前须落实内置 FFmpeg 及静态依赖的完整对应源码等许可义务，详见 resources/notices/media-engine.md。\r\n`, 'utf8')
if (mode === 'release') {
  const changelog = extractFile(join(unpacked, 'resources/app.asar'), 'CHANGELOG.md').toString('utf8')
  const entry = changelog.split(/^## /m).find(section => section.startsWith(metadataSource.version + ' · '))
  if (!entry) throw new Error('Missing release notes for ' + metadataSource.version)
  await writeFile(join(root, 'release', 'release-notes.md'), entry.trim() + '\n', 'utf8')
  await writeFile(join(unpacked, '使用说明.txt'), '\r\n\r\n' + entry.trim() + '\r\n', { flag: 'a' })
  await packageUpdate()
}
if (incrementalOnly) {
  console.log('Incremental-only release complete; full ZIP skipped')
  process.exit(0)
}
const archive = join(root, 'release', `${name}.zip`)
await new Promise((resolveResult, reject) => {
  const child = spawn(path7za, ['a', '-tzip', '-mx=5', archive, 'win-unpacked'], { cwd: output, windowsHide: true, stdio: 'inherit' })
  child.once('error', reject)
  child.once('close', (code) => code === 0 ? resolveResult() : reject(new Error(`ZIP failed: ${code}`)))
})
if (!(await stat(archive)).size) throw new Error('ZIP is empty')
await new Promise((resolveResult, reject) => {
  const child = spawn(path7za, ['t', archive], { windowsHide: true, stdio: 'inherit' })
  child.once('error', reject)
  child.once('close', (code) => code === 0 ? resolveResult() : reject(new Error(`ZIP integrity check failed: ${code}`)))
})
console.log(`ZIP: ${archive}`)
if (mode === 'release') {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(archive)) hash.update(bytes)
  await writeFile(`${archive}.sha256`, `${hash.digest('hex')}  ${name}.zip\n`, 'utf8')
}
console.log(note)

async function packageUpdate() {
  // 绑定 ASAR 完整性哈希的 EXE 不能跨版本复用，禁止误发此类小包。
  const executable = await readFile(join(unpacked, '羊驼AI影视.exe'))
  const sentinel = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'
  const wire = executable.indexOf(sentinel) + sentinel.length
  if (wire < sentinel.length || executable[wire] !== 1 || executable[wire + 1] < 5 || executable[wire + 6] !== 48) {
    throw new Error('Electron ASAR integrity configuration requires a full release')
  }
  // 基础资源变化时必须改用完整包，避免新代码配上旧运行库。
  const files = ['羊驼AI影视.exe', 'resources/app.asar', 'resources/app.asar.unpacked']
  const base = createHash('sha256')
  base.update(metadataSource.devDependencies.electron)
  async function walk(directory) {
    for (const entry of (await readdir(join(unpacked, directory))).sort()) {
      const relative = directory + entry
      if (files.includes(relative) || relative === '使用说明.txt' || relative === 'resources/update-base.txt') continue
      const path = join(unpacked, relative)
      if ((await stat(path)).isDirectory()) {
        await walk(relative + '/')
        continue
      }
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(path)) hash.update(chunk)
      base.update(JSON.stringify([relative, hash.digest('hex')]))
    }
  }
  await walk('')
  // Skill 随核心整体替换。两套 0.1.19 运行环境仅有两个初始化示例 JSON 的换行不同。
  // 仅匹配已核对的完整运行资源哈希，其他环境继续用自身指纹。
  const runtimeHash = base.digest('hex')
  const compatible = new Map([
    ['5ed697b1b3615aee541286e69f5767d0c5bba5a2272b9eaa5fa13261f37805a7', '5e637ca63fe6d429d0968b116404ae0c4e7793712c64d24eca092dcf38567710'],
    ['a7072507c734035f12ebb0dd6d8f7802bfb80e376109aed6762ad569dfd9ba39', 'e76bbff4cd864da844bfadeadf8d0e2391f2cb6726a6649b20fa52b1d16d30de']
  ])
  const fingerprint = compatible.get(runtimeHash) ?? runtimeHash
  await writeFile(join(unpacked, 'resources/update-base.txt'), fingerprint)
  // 0.1.17 的助手要求 EXE；仅在过渡版额外生成旧格式。
  if (metadataSource.version === '0.1.18') await zipUpdate('update', fingerprint, files)
  const core = await zipUpdate('core', fingerprint, files.slice(1))
  if (compatible.has(runtimeHash)) {
    for (const alias of compatible.values()) {
      if (alias !== fingerprint) await copyFile(core, join(root, 'release', 'core-' + metadataSource.version + '-' + alias + '.zip'))
    }
  }
  for (const filename of await readdir(join(root, 'release'))) {
    if (!filename.startsWith('core-' + metadataSource.version + '-') || !filename.endsWith('.zip')) continue
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(join(root, 'release', filename))) hash.update(bytes)
    await writeFile(join(root, 'release', filename + '.sha256'), `${hash.digest('hex')}  ${filename}\n`, 'utf8')
  }
}

async function zipUpdate(kind, fingerprint, files) {
  const patch = join(root, 'release', kind + '-' + metadataSource.version + '-' + fingerprint + '.zip')
  const temporary = join(output, randomUUID() + '.zip')
  for (const args of [['a', '-tzip', '-mx=7', '-mcu=on', temporary, ...files], ['t', temporary]]) {
    await new Promise((done, reject) => {
      const child = spawn(path7za, args, { cwd: unpacked, windowsHide: true, stdio: 'inherit' })
      child.once('error', reject)
      child.once('close', code => code === 0 ? done() : reject(new Error('Update ZIP failed: ' + code)))
    })
  }
  await rename(temporary, patch)
  console.log('Update ZIP bytes:', (await stat(patch)).size)
  return patch
}
