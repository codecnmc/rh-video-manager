import { cp, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { BuiltinSkillFiles } from '../ports/builtin-skill-files'
import { builtinSkillIdSchema, type BuiltinSkillId } from '../../../../shared/contracts/skills'

export class LocalBuiltinSkillFiles implements BuiltinSkillFiles {
  constructor(private readonly source: string) {}
  codexSkillsDirectory() { return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'skills') }
  async installed(): Promise<BuiltinSkillId[]> {
    const parent = this.codexSkillsDirectory()
    const entries = await readdir(parent, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const names = new Set<string>()
    for (const entry of entries) {
      // 同名目录保留；改过目录名的技能按 SKILL.md 声明的名称识别。
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const path = join(parent, entry.name, 'SKILL.md')
      try {
        if (!(await lstat(path)).isFile()) continue
        names.add(entry.name.toLowerCase())
        const file = await open(path, 'r')
        try {
          const { buffer, bytesRead } = await file.read(Buffer.alloc(4096), 0, 4096, 0)
          const header = buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '').split(/^---\s*$/m)
          if (header[0] !== '') continue
          const name = header[1]?.match(/^name:[ \t]*["']?([\w-]+)["']?[ \t]*(?:#.*)?\r?$/m)?.[1]
          if (name) names.add(name.toLowerCase())
        } finally { await file.close() }
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
        throw error
      }
    }
    return builtinSkillIdSchema.options.filter((id) => names.has(id))
  }
  async copyTo(parent: string, id: BuiltinSkillId = 'workbench-storyboard'): Promise<string> {
    builtinSkillIdSchema.parse(id)
    const target = join(parent, id)
    try { await lstat(target); throw new Error(`目标已有 ${id}，未覆盖现有技能；请先另行备份或选择其他导出目录`) }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
    await mkdir(parent, { recursive: true })
    const staging = await mkdtemp(join(parent, `.${id}-`))
    try {
      await cp(join(this.source, id), join(staging, id), { recursive: true, force: false, errorOnExist: true })
      await rename(join(staging, id), target)
      return target
    } finally { await rm(staging, { recursive: true, force: true }) }
  }
}
