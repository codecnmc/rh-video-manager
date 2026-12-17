const { Arch } = require('electron-builder')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

module.exports = async (context) => {
  if (context.electronPlatformName !== 'win32' || context.arch !== Arch.x64) {
    throw new Error('The bundled media engine supports Windows x64 packaging only')
  }
  const { prepareMediaEngine } = await import(pathToFileURL(join(__dirname, 'prepare.mjs')).href)
  await prepareMediaEngine()
  // 助手随程序增量包分发，用户机器无需安装编译器。
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
  require('node:child_process').execFileSync(compiler, [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
    '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll',
    '/out:' + join('out', 'main', 'WorkbenchUpdater.exe'), join('scripts', 'WorkbenchUpdater.cs')
  ], { cwd: context.appDir, stdio: 'inherit' })
}
