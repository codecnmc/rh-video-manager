import { randomUUID } from 'node:crypto'
import { defaultMcpName } from '../../shared/contracts/mcp'
import type { AccountService } from '../modules/accounts'
import type { WorkflowService } from '../modules/workflows'
import type { GenerationSourcesService } from '../modules/generation-sources'
import type { SettingsService } from '../modules/settings'
import type { WorkspaceService } from './workspace-service'
import type { BuiltinSkillService } from '../modules/skills'
import type { InitializeSource, InitializeIntegrations, InitializationStatus, InitializationIntegrationResult } from '../../shared/contracts/initialization'
import { initialWorkflows } from '../../shared/contracts/initialization'
import type { SidebarModule } from '../../shared/contracts/settings'
import type { GenerationTarget } from '../../shared/contracts/generation-sources'

export class InitializationService {
  private pending = false
  constructor(private readonly accounts: AccountService, private readonly workflows: WorkflowService,
    private readonly sources: GenerationSourcesService, private readonly settings: SettingsService,
    private readonly workspace: WorkspaceService, private readonly skills: BuiltinSkillService,
    private readonly seed: (projectId: string) => Promise<void>, private readonly integrations: (input: InitializeIntegrations, projectId: string) => Promise<{ messages: string[]; mcpInstalled: boolean }>,
    private readonly location: () => { directory: string; pending: string | null; error: string }) {}

  async prepare(): Promise<boolean> {
    const preferences = this.settings.preferences()
    if (this.location().error) { this.settings.save({ initializationStarted: true, initializationVersion: 0 }); return true }
    if ((preferences.initializationVersion ?? 0) >= 1) return false
    const configured = this.accounts.list().accounts.length > 0 || this.sources.list().sources.length > 0 ||
      this.workflows.list().length > 0 || (await this.workspace.load()).projects.length > 0
    // 新向导在校验前就保存账号，失败或中途退出时仍需继续剩余步骤。
    const unfinished = preferences.initializationStarted && preferences.initializationProvider &&
      !preferences.onboardingVersion
    if (configured && !unfinished) {
      // 清除历史启动标记，避免伪造完成记录影响 MCP 只读授权恢复。
      if (preferences.initializationStarted) this.settings.save({ initializationStarted: false })
      return false
    }
    if (!preferences.initializationStarted) this.settings.save({ initializationStarted: true })
    return true
  }
  async status(): Promise<InitializationStatus> {
    const preferences = this.settings.preferences()
    const target = preferences.initializationTarget
    const location = this.location()
    return { sidebarModules: preferences.sidebarModules ?? null, provider: preferences.initializationProvider ?? null, required: preferences.initializationStarted === true && (preferences.initializationVersion ?? 0) < 1,
      projectId: preferences.initializationProjectId ?? null,
      mcpName: preferences.mcpName ?? defaultMcpName,
      accountId: preferences.initializationAccountId ?? null,
      sourceId: target?.kind === 'comfyui' ? target.sourceId : !target && preferences.initializationProvider === 'comfyui' ? preferences.initializationSourceId ?? null : null, dataDirectory: location.directory, pendingDataDirectory: location.pending, dataDirectoryError: location.error }
  }
  private async serial<T>(action: () => Promise<T>): Promise<T> {
    if (this.pending) throw new Error('初始化操作正在进行，请稍候')
    this.pending = true
    try {
      if (!(await this.status()).required) throw new Error('当前无需首次初始化，请在设置中管理现有配置')
      return await action()
    } finally { this.pending = false }
  }
  async source(input: InitializeSource): Promise<void> {
    return this.serial(async () => {
      this.settings.save({ initializationProvider: input.provider, initializationTarget: undefined, initializationIntegrationsDone: false })
      if (input.provider === 'runninghub') {
        let accountId = input.accountId ?? this.settings.preferences().initializationAccountId ?? null
        if (!accountId) {
          const identity = randomUUID()
          const pool = this.accounts.save({ id: null, name: input.name, identity, apiKey: input.apiKey, concurrency: 0, enabled: true })
          accountId = pool.accounts.find((account) => account.identity === identity)!.id
        } else {
          const existing = this.accounts.list().accounts.find((account) => account.id === accountId)
          if (!existing) throw new Error('待校验账号不存在，请重新添加')
          this.accounts.save({ id: accountId, name: input.name, identity: existing.identity, apiKey: input.apiKey, concurrency: existing.concurrency, enabled: true })
        }
        this.settings.save({ initializationAccountId: accountId, initializationIntegrationsDone: false })
        // 添加后立即记住账号，校验失败重试时更新同一账号，不重复添加或泄露 Key。
        const selected = this.accounts.list().accounts.find((account) => account.id === accountId)!
        const pool = await this.accounts.refresh(accountId)
        const account = pool.accounts.find((entry) => entry.id === selected.id)!
        if (account.status !== 'ready' || account.queueStatus !== 'ready') throw new Error(`账号已保存，${account.error || account.queueError || '账号校验失败'}；请重试校验`)
        let videoId = ''
        for (const preset of initialWorkflows) {
          if (preset.name === '声音克隆' && !input.voiceClone || preset.name === '音色设计' && !input.voiceDesign) continue
          let workflow = this.workflows.list().find((item) => item.accountId === accountId && item.workflowId === preset.workflowId)
          if (!workflow) {
            const list = await this.workflows.saveAndInspect({ id: null, accountIds: [accountId], workflowId: preset.workflowId,
              name: preset.name, kind: preset.kind, enabled: true, isDefault: preset.required }, new Map([[accountId, this.accounts.credential(accountId)]]))
            workflow = list.find((item) => item.accountId === accountId && item.workflowId === preset.workflowId)!
          } else {
            await this.workflows.inspect(workflow.id, this.accounts.credential(accountId))
            workflow = this.workflows.get(workflow.id)
          }
          if (workflow.error || !workflow.checkedAt || workflow.application?.needsReview) throw new Error(`${preset.name}未通过校验：${workflow.error || '线上输入已变化，请取消勾选此声音工作流，进入工作台后再复核应用配置'}`)
          if (preset.required) videoId = workflow.id
        }
        this.saveDefaultRoute({ kind: 'rh', workflowConfigId: videoId })
      } else {
        const source = input.source
        const videos = source.workflows?.filter((workflow) => workflow.enabled && workflow.kind === 'video') ?? []
        if (videos.length !== 1) throw new Error('请导入并启用一个 H3 视频工作流作为默认工作流')
        const connection = await this.sources.inspect({ address: source.address })
        if (!connection.http || !connection.websocket || connection.missingNodes.length) throw new Error(connection.message || 'ComfyUI 连接校验未通过')
        const current = this.sources.list()
        this.sources.save({ ...current, sources: [...current.sources.filter((entry) => entry.id !== source.id), source] })
        this.settings.save({ initializationSourceId: source.id })
        for (const workflow of source.workflows ?? []) if (workflow.enabled) await this.sources.inspectWorkflow(workflow.id)
        this.saveDefaultRoute({ kind: 'comfyui', sourceId: source.id, workflowId: videos[0]!.id })
      }
      await this.ensureSample()
    })
  }
  private saveDefaultRoute(target: GenerationTarget): void {
    const id = this.settings.preferences().initializationRoutingRuleId ?? randomUUID()
    this.settings.save({ initializationRoutingRuleId: id })
    const current = this.sources.list()
    // 在向导中改选来源时替换同一条默认路由，后续新草稿也跟随最终选择。
    this.sources.save({ ...current, rules: [{ id, name: '默认视频生成来源', enabled: true, resolution: 'all', target }, ...current.rules.filter((rule) => rule.id !== id)] })
    this.settings.save({ initializationTarget: target })
  }
  private async ensureSample(): Promise<string> {
    let id = this.settings.preferences().initializationProjectId
    if (!id) { id = randomUUID(); this.settings.save({ initializationProjectId: id }) }
    await this.seed(id)
    return id
  }
  async install(input: InitializeIntegrations): Promise<InitializationIntegrationResult> {
    return this.serial(async () => {
      this.assertSource()
      const projectId = await this.ensureSample()
      const messages: string[] = []
      for (const skill of input.skills) {
        try { messages.push(await this.skills.installIfMissing(skill)) }
        catch { throw new Error(`技能 ${skill} 安装未完成；已安装的技能保留，请重试或取消勾选后继续`) }
      }
      const result = await this.integrations(input, projectId)
      this.settings.save({ initializationIntegrationsDone: true })
      return { ...result, messages: [...messages, ...result.messages] }
    })
  }
  private assertSource(): void {
    const target = this.settings.preferences().initializationTarget
    if (!target) throw new Error('请先完成生成来源校验')
    if (target.kind === 'rh') {
      if (!target.workflowConfigId) throw new Error('默认视频工作流尚未配置')
      const workflow = this.workflows.get(target.workflowConfigId)
      const account = this.accounts.list().accounts.find((item) => item.id === workflow.accountId)
      if (!workflow.enabled || !workflow.checkedAt || workflow.error || !account?.enabled || account.status !== 'ready' || account.queueStatus !== 'ready') throw new Error('账号或视频工作流尚未通过校验')
    } else {
      const { source, workflow } = this.sources.videoWorkflow(target.sourceId, target.workflowId)
      if (!source.enabled || !workflow.checkedAt || workflow.error) throw new Error('ComfyUI 视频工作流尚未通过校验')
    }
  }
  async complete(modules: SidebarModule[]): Promise<void> {
    return this.serial(async () => {
      this.assertSource()
      if (!this.settings.preferences().initializationIntegrationsDone) throw new Error('请先完成 MCP 与 Skill 步骤')
      await this.ensureSample()
      this.settings.save({ sidebarModules: modules, initializationVersion: 1, initializationStarted: false, onboardingVersion: 1 })
    })
  }
}
