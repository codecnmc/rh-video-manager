import { randomUUID } from 'node:crypto'
import { directorWorkflows, videoDraftSchema } from '../../shared/contracts/video'
import { mcpDraftWriteSchema, mcpSaveVideoGroupSchema, type McpSaveDraft, type McpSaveVideoGroup } from '../../shared/contracts/mcp-video'
import type { WorkspaceService } from './workspace-service'
import type { ReferenceService } from '../modules/assets'
import type { ReplaceDraftReference } from '../../shared/contracts/references'

export class WorkspaceDraftService {
  constructor(private readonly workspace: WorkspaceService, private readonly references: ReferenceService) {}

  async list(projectId: string) {
    const current = await this.workspace.load()
    const project = current.projects.find((item) => item.id === projectId)
    if (!project) throw new Error('项目不存在或已删除')
    return { revision: current.revision, groups: project.videoGroups ?? [], drafts: project.videoDrafts.map((draft) => ({ ...draft, references: this.references.list(draft.id) })) }
  }

  async listGroups(projectId: string) {
    const current = await this.workspace.load()
    const project = current.projects.find((item) => item.id === projectId)
    if (!project) throw new Error('项目不存在或已删除')
    return { revision: current.revision, groups: project.videoGroups ?? [] }
  }

  async saveGroup(raw: McpSaveVideoGroup, authorize: () => void) {
    const input = mcpSaveVideoGroupSchema.parse(raw)
    const current = await this.workspace.load()
    const project = current.projects.find((item) => item.id === input.projectId)
    if (!project) throw new Error('项目不存在或已删除')
    const groups = project.videoGroups ?? []
    if (input.id !== null && !groups.some((group) => group.id === input.id)) throw new Error('视频分组不属于当前项目')
    const group = { id: input.id ?? randomUUID(), name: input.name }
    // 只修改目标分组，保留其他分组及全部草稿；统一保存校验重名、数量和修订。
    const saved = await this.workspace.save({ expectedRevision: input.expectedRevision, workspace: {
      ...current, projects: current.projects.map((item) => item.id !== project.id ? item : { ...item,
        videoGroups: input.id === null ? [...groups, group] : groups.map((entry) => entry.id === group.id ? group : entry) })
    } }, authorize)
    return { revision: saved.revision, group }
  }

  async save(raw: McpSaveDraft, authorize: () => void, preserveDuration = false) {
    const input = mcpDraftWriteSchema.parse(raw)
    const current = await this.workspace.load()
    const project = current.projects.find((item) => item.id === input.projectId)
    if (!project) throw new Error('项目不存在或已删除')
    const existing = input.draft.id === null ? undefined : project.videoDrafts.find((draft) => draft.id === input.draft.id)
    if (input.draft.id !== null && !existing) throw new Error('视频草稿不存在或已删除')
    // MCP 只编辑纯提示词；清空旧富文本，避免编辑器优先加载旧文档覆盖新提示词。
    if (existing && existing.director?.mode !== input.draft.director?.mode) throw new Error('更新须保留原镜头模式，请另建草稿切换模式')
    const previous = existing?.director
    const next = input.draft.director
    if (previous && next?.mode === previous.mode) {
      next.secondPass ??= previous.secondPass
      next.autoStop ??= previous.autoStop
      if (next.mode === 'motion' && previous.mode === 'motion') {
        next.motionStart ??= previous.motionStart
        next.poseEnabled ??= previous.poseEnabled
        next.motionWidth ??= previous.motionWidth
        if (next.motionFrames === undefined) next.motionFrames = previous.motionFrames
        if (next.motionFrames) next.promptB ??= previous.promptB
        if (next.motionFrames?.length === 3) next.promptC ??= previous.promptC
      }
      if (next.mode === 'bridge' && previous.mode === 'bridge') next.reverse ??= previous.reverse
      if (next.mode === 'long' && previous.mode === 'long') {
        next.framesA ??= previous.framesA
        next.framesB ??= previous.framesB
        next.segments ??= previous.segments
      }
    }
    const plannedFrames = next?.mode === 'motion' ? next.motionFrames : undefined
    const duration = plannedFrames && preserveDuration
      ? Math.round(plannedFrames.reduce((sum, frames) => sum + frames, 0) / 24 * 1000) / 1000
      : next?.mode === 'long' ? Math.round(((next.framesA ?? 294) + (next.framesB ?? 306) +
      (next.segments ?? []).reduce((total, item) => total + item.frames, 0)) / 24 * 1000) / 1000
      : preserveDuration && existing ? existing.duration : input.draft.duration
    const draft = videoDraftSchema.parse({ ...existing, ...input.draft, duration, id: input.draft.id ?? randomUUID(), promptDocument: '',
      // 旧版导演台 MCP 省略分辨率，修改提示词时沿用草稿已选档位。
      resolution: input.draft.resolution ?? (input.draft.director ? existing?.resolution ?? (next?.mode === 'motion' ? '480P' : '720P') : undefined),
      shotContinuity: input.draft.shotContinuity ?? existing?.shotContinuity ?? 'independent',
      nextTransition: input.draft.nextTransition ?? existing?.nextTransition ?? 'cut',
      continuityTailSeconds: input.draft.continuityTailSeconds ?? existing?.continuityTailSeconds ?? 1 })
    const saved = await this.workspace.save({ expectedRevision: input.expectedRevision, workspace: {
      ...current, projects: current.projects.map((item) => item.id !== project.id ? item : { ...item,
        videoDrafts: existing ? item.videoDrafts.map((entry) => entry.id === draft.id ? draft : entry) : [...item.videoDrafts, draft] })
    } }, authorize)
    return { revision: saved.revision, draft, references: this.references.list(draft.id) }
  }

  private async requireDraft(projectId: string, draftId: string) {
    const current = await this.workspace.load()
    const draft = current.projects.find((project) => project.id === projectId)?.videoDrafts.find((entry) => entry.id === draftId)
    if (!draft) throw new Error('视频草稿不存在或已删除')
    return draft
  }

  async attach(projectId: string, draftId: string, assetId: string, authorize: () => void) {
    const draft = await this.requireDraft(projectId, draftId)
    authorize()
    return this.references.attach(draftId, projectId, assetId, draft.director ? directorWorkflows[draft.director.mode].videos : 3)
  }

  async detach(projectId: string, draftId: string, referenceId: string, authorize: () => void) {
    const draft = await this.requireDraft(projectId, draftId)
    const reference = this.references.list(draftId).find((item) => item.id === referenceId)
    if (!reference) throw new Error('素材引用不属于当前草稿')
    if (draft.director && (draft.prompt.includes(reference.label) ||
      draft.director.mode === 'motion' && (draft.director.promptB?.includes(reference.label) || draft.director.promptC?.includes(reference.label)) ||
      draft.director.mode === 'long' && (draft.director.promptB.includes(reference.label) || draft.director.segments?.some((part) => part.prompt.includes(reference.label))))) throw new Error('请先移除对应的镜头提示词引用并保存')
    authorize()
    this.references.detach(referenceId)
    return this.references.list(draftId)
  }
  async replaceReference(projectId: string, input: ReplaceDraftReference, authorize: () => void) {
    await this.requireDraft(projectId, input.draftId)
    authorize()
    return this.references.replace(input, projectId)
  }
}
