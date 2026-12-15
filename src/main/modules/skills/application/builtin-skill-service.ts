import type { BuiltinSkillFiles } from '../ports/builtin-skill-files'
import { builtinSkillIdSchema, type BuiltinSkillId } from '../../../../shared/contracts/skills'

export class BuiltinSkillService {
  constructor(private readonly files: BuiltinSkillFiles) {}
  installDirectory() { return this.files.codexSkillsDirectory() }
  installed() { return this.files.installed() }
  async installIfMissing(id: BuiltinSkillId): Promise<string> {
    if ((await this.installed()).includes(id)) return `${id} 已安装，已跳过`
    return `已安装 ${id}：${await this.install(id)}`
  }
  install(id: BuiltinSkillId = 'workbench-storyboard') { return this.files.copyTo(this.installDirectory(), builtinSkillIdSchema.parse(id)) }
  exportTo(parent: string, id: BuiltinSkillId = 'workbench-storyboard') { return this.files.copyTo(parent, builtinSkillIdSchema.parse(id)) }
}
