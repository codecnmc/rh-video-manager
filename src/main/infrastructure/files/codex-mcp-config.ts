import { mkdir, open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { parse } from 'smol-toml'
import { isDeepStrictEqual } from 'node:util'

export async function installCodexMcp(name: string, configuration: string): Promise<string> {
  const directory = process.env.CODEX_HOME || join(homedir(), '.codex')
  await mkdir(directory, { recursive: true })
  const path = join(directory, 'config.toml')
  let original = ''
  let exists = true
  try { original = await readFile(path, 'utf8') }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw new Error('无法读取 Codex 配置，请使用复制配置手动安装'); exists = false }
  try {
    const existing = parse(original)
    const desired = parse(configuration)
    const servers = existing.mcp_servers
    if (typeof servers === 'object' && servers !== null && Object.hasOwn(servers, name)) {
      const expected = desired.mcp_servers
      if (typeof expected === 'object' && expected !== null && Object.hasOwn(expected, name) &&
        isDeepStrictEqual(Reflect.get(servers, name), Reflect.get(expected, name))) return 'Codex 已配置此 MCP'
      throw new Error(`Codex 已有同名 MCP「${name}」，原配置已保留。请返回上一步换个名称后再安装。`)
    }
    // 解析整份候选文件验证 TOML，保留原文件的注释、格式和其他服务。
    parse(`${original}\n${configuration}`)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Codex 已有')) throw error
    throw new Error('Codex 配置格式无法安全合并，请复制配置手动安装')
  }
  const file = await open(path, exists ? 'a+' : 'ax+', 0o600).catch(() => { throw new Error('Codex 配置发生变化或不可写，请重试或手动安装') })
  try {
    if (await file.readFile('utf8') !== original) throw new Error('Codex 配置刚被更新，请重试；未覆盖现有内容')
    const addition = Buffer.from(`\n${configuration}`, 'utf8')
    await file.writeFile(addition)
    await file.sync()
  } finally { await file.close() }
  return `MCP 已写入 ${path}，请在 Codex 中重新加载连接或重新打开聊天`
}
