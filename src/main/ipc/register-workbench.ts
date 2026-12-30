import { registerWorkflowRuns } from './register-workflow-runs'
import type { WorkflowRunService } from '../modules/workflows'
import { registerVoices } from './register-voices'
import type { VoiceService } from '../modules/voices'
import { app, BrowserWindow, clipboard, dialog, ipcMain } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeFile, readFile, stat } from 'node:fs/promises'
import { generationTargetSchema } from '../../shared/contracts/generation-sources'
import { directorModeSchema, directorWorkflows } from '../../shared/contracts/video'
import type { GenerationSourcesService } from '../modules/generation-sources'
import { z } from 'zod'
import { downloadPreviewSchema, previewActionSchema, refreshGenerationResultsSchema, taskOutputActionSchema, releaseReservationSchema } from '../../shared/contracts/preview'
import type { PreviewMedia, PreviewSnapshot } from '../../shared/contracts/preview'
import { copyVideoDraftSchema, deleteWorkspaceEntitySchema, saveWorkspaceSchema } from '../../shared/contracts/workspace'
import type { Result } from '../../shared/contracts/desktop'
import type { WorkspaceService } from '../application/workspace-service'
import type { PreviewService, GenerationService } from '../modules/jobs'
import { queueCommandSchema, scheduleGenerationSchema, submitGenerationSchema } from '../../shared/contracts/generation'
import { consumptionFilterSchema } from '../../shared/contracts/consumption'
import { downloadPreview, exportManagedVideo } from '../infrastructure/files/download-preview'
import { generatedVideoName } from '../../shared/media-naming'
import { entityIdSchema, saveAccountSchema } from '../../shared/contracts/accounts'
import { inspectWorkflowSchema, saveWorkflowSchema, workflowTemplateSchema } from '../../shared/contracts/workflows'
import { importReferencesSchema, draftReferencesSchema, pasteReferenceImagesSchema, replaceDraftReferenceSchema, replaceLocalVideoSchema } from '../../shared/contracts/references'
import { attachAssetSchema } from '../../shared/contracts/assets'
import type { AccountService } from '../modules/accounts'
import type { WorkflowService } from '../modules/workflows'
import type { ReferenceService, LibraryService } from '../modules/assets'
import type { AssetMcpServer } from '../mcp/asset-server'
import { registerLibrary } from './register-library'
import { referenceExtensions } from '../infrastructure/files/reference-files'
import type { ExtensionService, ExtensionPageService } from '../modules/extensions'
import { registerExtensions } from './register-extensions'
import type { ProductionService } from '../modules/production'
import { registerProduction } from './register-production'
import type { ScriptLibraryService } from '../modules/scripts'
import type { SettingsService } from '../modules/settings'
import { registerPersonalLibrary } from './register-personal-library'
import { registerAssembly } from './register-assembly'
import type { AssemblyWindowHost } from './register-assembly'
import type { AssemblyService, AssemblyExportService, AssemblyRenderer } from '../modules/assembly'
import type { MediaEngine } from '../application/media-engine'
import { selectMediaEngine } from './select-media-engine'
import { registerDelivery } from './register-delivery'
import type { MigrationService } from '../modules/migration'
import type { BuiltinSkillService } from '../modules/skills'
import type { ImageGenerationService } from '../modules/image-generation'
import { registerImageGeneration } from './register-image-generation'
import { registerWorkbenchWindows, type WorkbenchWindowHost } from './register-workbench-windows'
import { registerWindowClose, type WindowClosePromptHost } from './register-window-close'
import type { InitializationService } from '../application/initialization-service'
import { registerInitialization } from './register-initialization'

export function registerWorkbench(workspace: WorkspaceService, previews: PreviewService, allowedUrl: (url: string) => boolean,
  accounts: AccountService, workflows: WorkflowService, references: ReferenceService, library: LibraryService, mcp: AssetMcpServer,
  extensions: ExtensionService, production: ProductionService, generation: GenerationService,
  prepareDownload: (media: PreviewMedia) => PreviewMedia = (media) => media,
  readTaskDiagnostics: (task: PreviewSnapshot) => string = () => { throw new Error('任务日志尚未配置') },
  personalLibrary?: { directorAccess?: { unlocked(): boolean; unlock(password: string): boolean }; library: ScriptLibraryService; settings: SettingsService; pages: ExtensionPageService; assembly?: AssemblyService; assemblyExport?: AssemblyExportService; assemblyRenderer?: (ffmpeg: string, ffprobe: string) => AssemblyRenderer;
    initialization?: InitializationService; sources?: GenerationSourcesService; runs?: WorkflowRunService; voices?: VoiceService; mediaEngine?: MediaEngine; migration?: MigrationService; skills?: BuiltinSkillService; images?: ImageGenerationService; assemblyWindows?: AssemblyWindowHost; workbenchWindows?: WorkbenchWindowHost; closePrompts?: WindowClosePromptHost }): void {
  const handle = <T>(channel: string, action: (input: unknown, window: BrowserWindow) => Promise<T>) => {
    ipcMain.handle(channel, async (event, input: unknown): Promise<Result<T>> => {
      const window = BrowserWindow.fromWebContents(event.sender)
      const frame = event.senderFrame
      const developmentUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
      const expected = developmentUrl ?? pathToFileURL(join(__dirname, '../renderer/index.html')).href
      if (!window || !frame || frame !== event.sender.mainFrame || !expected || new URL(frame.url).href.split('#')[0] !== new URL(expected).href.split('#')[0]) {
        return { ok: false, error: '请求来源不受信任' }
      }
      const initializing = new URL(frame.url).hash === '#initialization'
      const setupChannels = ['initialization:', 'skills:installed', 'window:', 'generation-sources:import-workflow', 'generation-sources:list', 'accounts:list', 'mcp:copy-config', 'mcp:choose-directory', 'mcp:preferences', 'mcp:status']
      const setupExport = channel === 'workflows:export-template' && z.object({ template: z.literal('accelerated') }).safeParse(input).success
      if (initializing && !setupExport && !setupChannels.some((prefix) => channel.startsWith(prefix)) || !initializing && channel.startsWith('initialization:') && channel !== 'initialization:status') return { ok: false, error: '此操作仅限初始化窗口' }
      try { personalLibrary?.migration?.assertAvailable(); return { ok: true, value: await action(input, window) } }
      catch (error) {
        if (error instanceof z.ZodError) return { ok: false, error: '输入格式不正确，请检查字段内容' }
        // 不向 renderer 返回网络异常、URL 或凭据；业务异常仅使用本地固定提示。
        return { ok: false, error: error instanceof Error && !/fetch|https?:|wss?:/i.test(error.message) ? error.message : '操作未完成，请稍后重试' }
      }
    })
  }
  if (personalLibrary?.initialization) registerInitialization(handle, personalLibrary.initialization)
  if (personalLibrary?.sources) {
    const sources = personalLibrary.sources
    handle('generation-sources:resolve', async (input) => {
      const parsed = z.object({ resolution: z.enum(['480P', '720P', '1080P']), target: generationTargetSchema.optional(),
        directorMode: directorModeSchema.optional() }).parse(input)
      if (parsed.directorMode) {
        const route = await workflows.resolveDirector(parsed.directorMode)
        return { ...route, revision: sources.list().revision }
      }
      const target = sources.resolve(parsed.resolution, parsed.target)
      let name = 'RH · 自动选择启用账号及其默认工作流'
      if (target.kind === 'comfyui') {
        name = `ComfyUI · ${sources.get(target.sourceId).name} · ${sources.videoWorkflow(target.sourceId, target.workflowId).workflow.name}`
      } else if (target.workflowConfigId) {
        const workflow = workflows.get(target.workflowConfigId)
        const account = accounts.list().accounts.find((item) => item.id === workflow.accountId)
        if (!account?.enabled) throw new Error('请选择启用的工作流所属账号')
        name = `RH · ${account.name} · ${workflow.name}`
      }
      const revision = sources.list().revision
      const comfyBusy = !parsed.target && target.kind === 'comfyui' ? await sources.hasRunningTasks(target.sourceId) : undefined
      return { target, name, revision, comfyBusy }
    })
    handle('generation-sources:list', async () => sources.list())
    handle('generation-sources:save', async (input) => sources.save(input))
    handle('generation-sources:test', (input) => sources.inspect(input))
    handle('generation-sources:import-workflow', async (_input, window) => {
      const selected = await dialog.showOpenDialog(window, { title: '导入 ComfyUI API 格式工作流', properties: ['openFile'], filters: [{ name: 'JSON 工作流', extensions: ['json'] }] })
      const path = selected.filePaths[0]
      if (selected.canceled || !path) return null
      const info = await stat(path)
      if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('工作流文件超过 2MB 或无效')
      const json = await readFile(path, 'utf8')
      return sources.validateImport(json)
    })
  }
  if (personalLibrary?.runs) registerWorkflowRuns(handle, personalLibrary.runs, workflows, library)
  if (personalLibrary?.voices) registerVoices(handle, personalLibrary.voices)
  const access = personalLibrary?.directorAccess
  if (access) {
    handle('director:unlocked', async () => access.unlocked())
    handle('director:unlock', async (input) => access.unlock(z.string().min(1).max(128).parse(input)))
  }
  handle('workspace:load', () => workspace.load())
  if (personalLibrary?.closePrompts) registerWindowClose(handle, personalLibrary.closePrompts)
  handle('generation:queue', async (input) => generation.controlQueue(queueCommandSchema.parse(input)))
  handle('generation:schedule', (input) => generation.schedule(scheduleGenerationSchema.parse(input)))
  handle('workspace:save', (input) => workspace.save(saveWorkspaceSchema.parse(input)))
  handle('workspace:copy-video', (input) => workspace.copyVideoDraft(copyVideoDraftSchema.parse(input)))
  handle('workspace:delete', async (input, window) => {
    const parsed = deleteWorkspaceEntitySchema.parse(input)
    if (parsed.kind === 'project' && personalLibrary?.assemblyWindows?.hasProject(parsed.projectId)) throw new Error('此项目仍在独立剪辑窗口中打开，请先关闭该窗口再删除项目')
    if (parsed.kind === 'project' && personalLibrary?.images?.hasPending(parsed.projectId)) throw new Error('仍有未结束或受理不明的图片任务，不能删除所属项目')
    if (parsed.kind === 'project' && generation.hasPending(parsed.projectId)) {
      throw new Error('仍有未完成或受理不明的视频任务，不能删除所属项目或草稿')
    }
    if (parsed.kind !== 'episode' && production.hasPending(parsed.projectId, parsed.kind === 'video' ? parsed.id : undefined)) {
      throw new Error('仍有未完成的台词任务，请先取消或等待完成再删除')
    }
    if (parsed.kind === 'project' && previews.list().some(task => task.projectId === parsed.projectId &&
      !['success', 'failed', 'cancelled'].includes(task.remoteStatus))) {
      throw new Error('仍有未结束或状态未知的远端任务，请先确认任务终止再删除')
    }
    const monitoring = new Set<string>()
    if (parsed.kind === 'video') {
      const pending = generation.pendingForDraftDeletion(parsed.projectId, parsed.id)
      if (pending.length) {
        const states = { unknown: '状态未知', queued: '排队中', running: '运行中', success: '成功', failed: '失败', cancelled: '已取消' }
        const details = pending.map(task => `${task.taskId || task.id} · ${states[task.remoteStatus]}${task.cancelState === 'requested' ? '（已请求取消）' : ''}`)
        const result = await dialog.showMessageBox(window, {
          type: 'warning', title: '强行删除草稿', message: `仍有 ${pending.length} 个远端任务待核对，强行删除草稿？`,
          detail: '仅移除本地草稿。远端任务会继续监听，仍可能产生费用。\n\n' + details.join('\n'),
          buttons: ['返回', '强行删除'], defaultId: 0, cancelId: 0
        })
        if (result.response !== 1) throw new Error('已取消删除草稿')
        for (const task of generation.pendingForDraftDeletion(parsed.projectId, parsed.id)) {
          if (!pending.some(item => item.id === task.id && item.remoteStatus === task.remoteStatus)) {
            throw new Error('关联任务已变化，请重新确认删除')
          }
          monitoring.add(task.id)
        }
        if (production.hasPending(parsed.projectId, parsed.id)) throw new Error('仍有未完成的台词任务，请先取消或等待完成再删除')
      }
    }
    const updated = await workspace.remove(parsed)
    if (parsed.kind === 'project' && mcp.status().projectId === parsed.projectId) mcp.stop()
    for (const task of previews.list()) {
      if (monitoring.has(task.id)) continue
      if (task.projectId === parsed.projectId && (parsed.kind === 'project' || parsed.kind === 'video' && task.draftId === parsed.id)) previews.disconnect(task.id)
    }
    return updated
  })
  registerLibrary(handle, library, workspace, mcp, personalLibrary?.settings)
  registerExtensions(handle, extensions, workspace, personalLibrary?.pages)
  registerProduction(handle, production)
  if (personalLibrary?.images) registerImageGeneration(handle, personalLibrary.images)
  if (personalLibrary?.workbenchWindows) registerWorkbenchWindows(handle, workspace, personalLibrary.settings, personalLibrary.workbenchWindows, personalLibrary.images)
  if (personalLibrary?.migration && personalLibrary.skills) registerDelivery(handle, personalLibrary.migration, personalLibrary.skills)
  if (personalLibrary) registerPersonalLibrary(handle, personalLibrary.library, personalLibrary.settings)
  if (personalLibrary?.assembly) registerAssembly(handle, personalLibrary.assembly, personalLibrary.assemblyExport, personalLibrary.assemblyRenderer, personalLibrary.mediaEngine,
    personalLibrary.assemblyWindows, personalLibrary.settings, async (projectId) => {
      if (projectId && !(await workspace.load()).projects.some((project) => project.id === projectId)) throw new Error('项目已不可用')
    })
  handle('accounts:list', async () => accounts.list())
  handle('accounts:save', async (input) => {
    const parsed = saveAccountSchema.parse(input)
    if (parsed.id && personalLibrary?.runs?.hasPending(parsed.id)) throw new Error('该账号仍有工作流任务未完成或受理待核对')
    if (parsed.id) generation.assertAccountEditable(parsed.id, accounts.isKeyOnlyUpdate(parsed))
    return accounts.save(parsed)
  })
  handle('accounts:delete', async (input) => {
    const { id } = entityIdSchema.parse(input)
    if (generation.hasPending(undefined, undefined, id)) throw new Error('该账号仍有未完成或受理不明的视频任务，不能删除')
    if (previews.list().some((preview) => preview.accountId === id && preview.connection !== 'completed')) throw new Error('请先移除该账号的任务监听，再删除账号配置')
    if (workflows.list().some((workflow) => workflow.accountId === id)) throw new Error('请先删除该账号的工作流配置，再删除账号')
    if (personalLibrary?.runs?.hasPending(id)) throw new Error('该账号仍有工作流任务未完成或受理待核对')
    return accounts.remove(id)
  })
  handle('accounts:refresh', async (input) => accounts.refresh(z.object({ id: z.string().uuid().nullable() }).parse(input).id))
  handle('workflows:list', async () => workflows.list())
  handle('workflows:export-template', async (input, window) => {
    const { template } = z.object({ template: workflowTemplateSchema.default('accelerated') }).parse(input ?? {})
    const content = workflows.exportTemplate(template)
    const names = { accelerated: 'H3全能参考工作流-加速版', 'qwen3-voice-design': 'Qwen3 TTS语音生成 音色设计', 'voxcpm2-voice-clone': 'VoxCPM2+音色克隆' }
    const selected = await dialog.showSaveDialog(window, { title: `下载${names[template]}`, defaultPath: `${names[template]}.json`,
      filters: [{ name: 'ComfyUI 工作流', extensions: ['json'] }] })
    if (selected.canceled || !selected.filePath) return false
    try { await writeFile(selected.filePath, content, 'utf8') }
    catch { throw new Error('工作流保存失败，请检查保存位置和磁盘空间') }
    return true
  })
  handle('workflows:save', async (input) => {
    const parsed = saveWorkflowSchema.parse(input)
    if (parsed.id && personalLibrary?.runs?.hasPending(undefined, parsed.id)) throw new Error('工作流仍有未完成或受理待核对的任务')
    if (parsed.id && generation.hasPending(undefined, undefined, undefined, parsed.id)) throw new Error('该工作流仍有未完成或受理不明的视频任务，暂不能修改')
    const available = new Set(accounts.list().accounts.map((account) => account.id))
    if (parsed.accountIds.some((id) => !available.has(id))) throw new Error('所属账号不存在')
    const credentials = new Map(parsed.accountIds.map((id) => [id, accounts.credential(id)] as const))
    return workflows.saveAndInspect(parsed, credentials)
  })
  handle('workflows:delete', async (input) => {
    const { id } = entityIdSchema.parse(input)
    if (personalLibrary?.runs?.hasPending(undefined, id)) throw new Error('工作流仍有未完成或受理待核对的任务')
    if (generation.hasPending(undefined, undefined, undefined, id)) throw new Error('该工作流仍有未完成或受理不明的视频任务，不能删除')
    return workflows.remove(id)
  })
  handle('workflows:inspect', async (input) => {
    const { id } = inspectWorkflowSchema.parse(input)
    const workflow = workflows.get(id)
    if (!workflow.accountId) throw new Error('请先为工作流配置所属账号')
    if (personalLibrary?.runs?.hasPending(undefined, id)) throw new Error('该工作流有未结束任务，暂不能更新检测配置')
    return workflows.inspect(id, workflow.provider === 'comfyui' ? '' : accounts.credential(workflow.accountId))
  })
  const savedDraft = async (id: string) => {
    const current = await workspace.load()
    const project = current.projects.find((item) => item.videoDrafts.some((draft) => draft.id === id))
    const draft = project?.videoDrafts.find((item) => item.id === id)
    if (!project || !draft) throw new Error('视频草稿不存在，请先保存')
    return { project, draft }
  }
  handle('references:list', async (input) => {
    const { draftId } = draftReferencesSchema.parse(input)
    await savedDraft(draftId)
    return references.list(draftId)
  })
  handle('references:import', async (input, window) => {
    const { draftId, kind } = importReferencesSchema.parse(input)
    const { project, draft } = await savedDraft(draftId)
    const videoLimit = draft.director ? directorWorkflows[draft.director.mode].videos : 3
    if (!videoLimit && kind === 'video') throw new Error('当前镜头只支持图片与音频参考')
    const selection = await dialog.showOpenDialog(window, { title: '添加参考素材', properties: ['openFile', 'multiSelections'],
      filters: [{ name: '参考素材', extensions: referenceExtensions[kind] }] })
    if (selection.canceled) return references.list(draftId)
    if (kind === 'video' && references.list(draftId).filter((item) => item.kind === 'video').length + selection.filePaths.length > videoLimit) {
      throw new Error(`当前镜头最多使用 ${videoLimit} 段原片`)
    }
    references.capacity(draftId, kind, selection.filePaths.length)
    const imported = await library.import({ projectId: project.id, categoryId: null, tags: [], prompt: '', notes: '', kind }, selection.filePaths)
    for (const asset of imported) references.attach(draftId, project.id, asset.id, videoLimit)
    return references.list(draftId)
  })
  handle('references:attach', async (input) => {
    const { draftId, assetId } = attachAssetSchema.parse(input)
    const { project, draft } = await savedDraft(draftId)
    return references.attach(draftId, project.id, assetId, draft.director ? directorWorkflows[draft.director.mode].videos : 3)
  })
  handle('references:replace', async (input) => {
    const parsed = replaceDraftReferenceSchema.parse(input)
    const { project } = await savedDraft(parsed.draftId)
    return references.replace(parsed, project.id)
  })
  handle('references:replace-local-video', async (input, window) => {
    const parsed = replaceLocalVideoSchema.parse(input)
    const selection = await dialog.showOpenDialog(window, {
      title: '选择本地视频替换当前引用', properties: ['openFile'],
      filters: [{ name: '视频', extensions: referenceExtensions.video }]
    })
    const [path] = selection.filePaths
    if (selection.canceled || !path) return null
    const { project } = await savedDraft(parsed.draftId)
    return references.replaceLocalVideo(parsed, project.id, path)
  })
  handle('references:paste-images', async (input) => {
    const { draftId, images } = pasteReferenceImagesSchema.parse(input)
    const { project, draft } = await savedDraft(draftId)
    return references.importImages(draftId, project.id, draft.title, images)
  })
  handle('references:remove', async (input) => {
    const { id } = entityIdSchema.parse(input)
    const reference = references.get(id)
    const { draft } = await savedDraft(reference.draftId)
    if (draft.prompt.includes(reference.label) ||
      draft.director?.mode === 'motion' && (draft.director.promptB?.includes(reference.label) || draft.director.promptC?.includes(reference.label)) ||
      draft.director?.mode === 'long' && (draft.director.promptB.includes(reference.label) || draft.director.segments?.some((part) => part.prompt.includes(reference.label)))) {
      throw new Error('请先移除提示词中的对应引用并保存，再解除素材关联')
    }
    references.detach(id)
  })
  handle('references:reveal', async (input) => { references.reveal(entityIdSchema.parse(input).id) })
  handle('window:maximized', async (_input, window) => window.isMaximized())
  handle('window:action', async (input, window) => {
    const { action } = z.object({ action: z.enum(['minimize', 'maximize', 'close']) }).parse(input)
    if (action === 'minimize') window.minimize()
    if (action === 'maximize') { if (window.isMaximized()) window.unmaximize(); else window.maximize() }
    if (action === 'close') window.close()
    return !window.isDestroyed() && window.isMaximized()
  })
  handle('generation:submit', async (input) => generation.submit(submitGenerationSchema.parse(input)))
  handle('generation:consumption-ledger', async (input) => generation.consumptionLedger(consumptionFilterSchema.parse(input)))
  handle('generation:refresh-consumption', async (input) => generation.refreshConsumption(previewActionSchema.parse(input).id))
  handle('generation:retry-final-archive', async (input, window) => {
    const { id } = previewActionSchema.parse(input)
    const task = generation.list().find((item) => item.id === id)
    if (!task) throw new Error('任务记录不存在')
    if (task.continuityReference?.status === 'failed' && personalLibrary?.mediaEngine) {
      if (!await selectMediaEngine(personalLibrary.mediaEngine, window)) return
    }
    generation.retryFinalArchive(id)
  })
  handle('generation:release-reservation', async (input) => generation.releaseReservation(releaseReservationSchema.parse(input)))
  handle('generation:confirm-cancellation', async (input) => generation.confirmCancellation(releaseReservationSchema.parse(input)))
  function diagnosticTask(input: unknown) {
    const { id } = previewActionSchema.parse(input)
    const task = generation.list().find((item) => item.id === id)
    if (!task) throw new Error('任务记录不存在')
    return task
  }
  handle('preview:read-diagnostics', async (input) => readTaskDiagnostics(diagnosticTask(input)))
  handle('preview:recheck-workflow', (input) => generation.recheckWorkflow(previewActionSchema.parse(input).id))
  handle('preview:export-diagnostics', async (input, window) => {
    const task = diagnosticTask(input)
    const id = task.id
    const content = readTaskDiagnostics(task)
    const selected = await dialog.showSaveDialog(window, { title: '导出任务诊断日志', defaultPath: `video-task-${task.taskId || id}.jsonl`,
      filters: [{ name: 'JSON Lines 日志', extensions: ['jsonl'] }] })
    if (selected.canceled || !selected.filePath) return false
    try { await writeFile(selected.filePath, content, 'utf8') }
    catch { throw new Error('日志导出失败，请检查保存位置和磁盘空间') }
    return true
  })
  handle('generation:refresh-results', async (input) => {
    const parsed = refreshGenerationResultsSchema.parse(input)
    return generation.refreshResults(parsed.id, parsed.workflowUnchangedConfirmed)
  })
  handle('preview:output-action', async (input) => {
    const { id, index, action } = taskOutputActionSchema.parse(input)
    const task = previews.list().find((item) => item.id === id) ?? generation.list().find((item) => item.id === id)
    const media = task?.resultVideos?.[index]
    if (!media || !allowedUrl(media.source)) throw new Error('该平台视频地址不可用，请重新获取结果')
    if (action === 'download') return downloadPreview(media, allowedUrl)
    clipboard.writeText(media.source)
    return true
  })
  handle('preview:list', async () => {
    generation.resume()
    return generation.listWithPreviews()
  })
  handle('preview:disconnect', async (input) => {
    const { id } = previewActionSchema.parse(input)
    const job = generation.list().find((item) => item.id === id)
    if (job && !job.manualCancellationConfirmedAt && !['success', 'failed', 'cancelled'].includes(job.remoteStatus)) throw new Error('生成任务尚未确认终态，不能移除可靠性监听')
    if (previews.list().some((task) => task.id === id)) previews.disconnect(id)
  })
  handle('preview:cancel', async (input) => { await previews.get(previewActionSchema.parse(input).id).cancel() })
  handle('preview:download', async (input) => {
    const { id, kind } = downloadPreviewSchema.parse(input)
    const saved = generation.list().find((task) => task.id === id)
    if (kind === 'final' && saved?.finalArchive?.status === 'ready' && saved.finalArchive.assetId && saved.finalArchive.source === saved.final?.source) {
      const asset = library.get(saved.finalArchive.assetId)
      return exportManagedVideo(library.media(asset.id).path, asset.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_'))
    }
    const media = (previews.list().find((task) => task.id === id) ?? generation.list().find((task) => task.id === id))?.[kind]
    if (!media) throw new Error('该预览尚未生成')
    return downloadPreview(prepareDownload(media), allowedUrl, kind === 'final' ? generatedVideoName('最终成片', id, saved?.submittedAt ?? media.receivedAt) : undefined)
  })
  handle('preview:copy-url', async (input) => {
    const { id, kind } = downloadPreviewSchema.parse(input)
    const media = (previews.list().find((task) => task.id === id) ?? generation.list().find((task) => task.id === id))?.[kind]
    if (!media || !allowedUrl(media.source)) throw new Error('该预览没有可复制的媒体地址')
    clipboard.writeText(media.source)
  })
}
