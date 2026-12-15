import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { videoDraftSchema } from '../../../shared/contracts/video'
import type { WorkspaceService } from '../../application/workspace-service'
import type { SettingsService } from '../../modules/settings'
import type { LibraryService, ReferenceService } from '../../modules/assets'

export async function seedInitializationSample(directory: string, projectId: string, workspace: WorkspaceService,
  settings: SettingsService, library: LibraryService, references: ReferenceService): Promise<void> {
  let current = await workspace.load()
  let project = current.projects.find((item) => item.id === projectId)
  if (!project) {
    const template: unknown = JSON.parse(await readFile(join(directory, 'sample-draft.json'), 'utf8'))
    const draft = videoDraftSchema.omit({ id: true }).parse(template)
    current = await workspace.save({ expectedRevision: current.revision, workspace: { ...current, projects: [...current.projects,
      { id: projectId, name: '默认项目', sample: true, episodes: [], videoDrafts: [{ ...draft, id: randomUUID(), generationTarget: settings.preferences().initializationTarget }] }] } })
    project = current.projects.find((item) => item.id === projectId)!
  }
  const draft = project.videoDrafts[0]
  if (!draft) throw new Error('默认项目缺少示例草稿，请检查初始化数据')
  const target = settings.preferences().initializationTarget
  if (JSON.stringify(draft.generationTarget) !== JSON.stringify(target)) {
    await workspace.save({ expectedRevision: current.revision, workspace: { ...current, projects: current.projects.map((item) => item.id !== projectId ? item : {
      ...item, videoDrafts: item.videoDrafts.map((entry) => entry.id === draft.id ? { ...entry, generationTarget: target } : entry)
    }) } })
  }
  const inputs = z.array(z.object({ file: z.string().regex(/^sample-reference-\d+\.png$/), kind: z.literal('image'), label: z.string() }))
    .parse(JSON.parse(await readFile(join(directory, 'sample-references.json'), 'utf8')))
  for (const input of inputs) {
    if (references.list(draft.id).some((reference) => reference.label === input.label)) continue
    const assets = await library.import({ projectId, categoryId: null, kind: input.kind, tags: ['初始化示例'], prompt: '', notes: '耄耋第一章工作流测试参考' }, [join(directory, input.file)])
    references.attach(draft.id, projectId, assets[0]!.id)
  }
}
