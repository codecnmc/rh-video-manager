import type { BuiltinSkillId } from '../../../../shared/contracts/skills'

export interface BuiltinSkillFiles {
  installed(): Promise<BuiltinSkillId[]>
  copyTo(parent: string, id: BuiltinSkillId): Promise<string>
  codexSkillsDirectory(): string
}
