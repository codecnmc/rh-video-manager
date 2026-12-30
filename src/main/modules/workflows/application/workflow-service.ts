import { saveWorkflowApplicationSchema, type SaveWorkflowApplication, type SaveWorkflow, type Workflow, type WorkflowTemplate } from '../../../../shared/contracts/workflows'
import { initialWorkflowApplication, reconcileWorkflowApplication, suggestWorkflowApplication } from './workflow-application'
import type { WorkflowGateway, WorkflowRepository, LocalWorkflowCatalog } from '../ports/workflows'
import { WorkflowInspectionError } from '../ports/workflows'
import type { AccountService } from '../../accounts'
import { directorWorkflows, type DirectorMode } from '../../../../shared/contracts/video'

export class WorkflowService {
  constructor(private readonly repository: WorkflowRepository, private readonly gateway: WorkflowGateway, private readonly id: () => string,
    _legacyTemplateContent = '', private readonly acceleratedTemplateContent = '', private readonly additionalTemplates: Partial<Record<WorkflowTemplate, string>> = {},
    private readonly local?: LocalWorkflowCatalog, private readonly accounts?: Pick<AccountService, 'list' | 'credential'>) {}

  async resolveDirector(mode: DirectorMode) {
    const accounts = this.accounts
    if (!accounts) throw new Error('账号池尚未就绪')
    const preset = directorWorkflows[mode]
    const candidates = accounts.list().accounts.filter((account) => account.enabled)
    if (!candidates.length) throw new Error('请先在账号池添加或启用一个 RunningHub 账号')
    const existing = this.repository.list().filter((entry) => entry.workflowId === preset.workflowId)
    const available = candidates.map((account) => {
      const queue = account.queueStatus === 'ready' ? account.queue : null
      // 已知有空位的账号优先，容量待同步的账号排在已满的账号之前。
      const slots = queue ? queue.concurrentLimit - queue.totalCurrentTasks : 0.5
      return { account, slots, configured: existing.find((entry) => entry.accountId === account.id) }
    }).filter(({ configured }) => !configured || configured.enabled && (configured.kind ?? 'video') === 'video')
    available.sort((a, b) => b.slots - a.slots || Number(Boolean(b.configured)) - Number(Boolean(a.configured)))
    if (!available.length) throw new Error(`请检查工作流 ${preset.workflowId} 的启用状态和视频类型`)

    // 只在付费确认前用各自的凭据读取指定线上图。确认后交给任务队列锁定账号和配置。
    for (const { account, configured } of available) {
      let capabilities: Workflow['capabilities']
      try {
        const credential = accounts.credential(account.id)
        capabilities = await this.gateway.inspect(preset.workflowId, credential)
        if (accounts.credential(account.id) !== credential) continue
      } catch { continue }
      // 等待网络时其他窗口可能已绑定、停用或删除配置，复用最新记录并尊重用户改动。
      const current = this.repository.list().find((entry) =>
        entry.accountId === account.id && entry.workflowId === preset.workflowId)
      if (configured && configured.id !== current?.id) continue
      if (current && (!current.enabled || (current.kind ?? 'video') !== 'video')) continue
      const workflow: Workflow = {
        ...(current ?? { id: this.id(), accountId: account.id, workflowId: preset.workflowId,
          name: `导演台 · ${preset.name}`, enabled: true, isDefault: false, kind: 'video' }),
        capabilities, checkedAt: new Date().toISOString(), error: ''
      }
      this.repository.save(workflow)
      return { target: { kind: 'rh' as const, workflowConfigId: workflow.id }, confirmedAccountId: account.id,
        name: `RH · ${account.name} · ${preset.name}（${preset.workflowId}）` }
    }
    throw new Error(`启用的账号均未能读取工作流 ${preset.workflowId}，请核对访问权限与网络`)
  }
  exportTemplate(template: WorkflowTemplate = 'accelerated'): string {
    const content = template === 'accelerated' ? this.acceleratedTemplateContent : this.additionalTemplates[template]
    if (!content) throw new Error('工作流模板尚未配置')
    return content
  }
  list(): Workflow[] { return [...this.repository.list(), ...(this.local?.listWorkflows() ?? [])].map((workflow) => ({ ...workflow,
    application: workflow.application ?? (workflow.form ? suggestWorkflowApplication(workflow.form) : null) })) }
  get(id: string): Workflow {
    const workflow = this.list().find((entry) => entry.id === id)
    if (!workflow) throw new Error('工作流配置不存在')
    return workflow
  }
  forAccount(id: string, accountId: string): Workflow {
    const workflow = this.get(id)
    if (workflow.accountId !== accountId) throw new Error('工作流不属于所选账号，不能跨账号调用私有工作流')
    if ((workflow.kind ?? 'video') !== 'video') throw new Error('所选工作流不是视频生成类型')
    if (!workflow.enabled) throw new Error('工作流已停用')
    return workflow
  }
  save(input: Omit<SaveWorkflow, 'accountIds'> & { accountId: string }): Workflow[] {
    this.saveForAccounts({ ...input, accountIds: [input.accountId] })
    return this.list()
  }
  private saveForAccounts(input: SaveWorkflow): Workflow[] {
    if (input.kind === 'image') throw new Error('图片工作流模式已停用，原配置和历史记录保留')
    const existing = input.id ? this.get(input.id) : null
    if (existing?.provider === 'comfyui') throw new Error('请在生成来源中编辑本地工作流')
    const originalOwner = existing?.accountId
    // 仍选中原账号时保留其配置 ID，避免历史记录和已检测表单被分配给其他账号。
    const primaryOwner = originalOwner && input.accountIds.includes(originalOwner) ? originalOwner : input.accountIds[0]
    if (!primaryOwner) throw new Error('请至少选择一个账号')
    const duplicate = this.list().find((entry) => entry.id !== input.id && entry.accountId &&
      input.accountIds.includes(entry.accountId) && entry.workflowId === input.workflowId)
    if (duplicate) throw new Error('所选账号中已有该工作流 ID，请在对应账号的配置中编辑')
    const kind = input.kind ?? 'video'
    const makeEntry = (accountId: string): Workflow => {
      const unchanged = existing?.accountId === accountId && existing.workflowId === input.workflowId && (existing.kind ?? 'video') === kind
      return { id: accountId === primaryOwner && existing ? existing.id : this.id(), accountId, kind,
        name: input.name, workflowId: input.workflowId, enabled: input.enabled, isDefault: input.isDefault,
        application: unchanged ? existing.application ?? null : null, form: unchanged ? existing.form ?? null : null,
        capabilities: unchanged ? existing.capabilities : null, checkedAt: unchanged ? existing.checkedAt : null,
        error: unchanged ? existing.error : '' }
    }
    const primary = makeEntry(primaryOwner)
    const additional = input.accountIds.filter((id) => id !== primaryOwner).map(makeEntry)
    this.repository.save(primary, additional)
    return [primary, ...additional]
  }
  async saveAndInspect(input: SaveWorkflow, credentials: ReadonlyMap<string, string>): Promise<Workflow[]> {
    if (input.accountIds.some((id) => !credentials.get(id))) throw new Error('所属账号的凭据不可用')
    const previous = input.id ? this.get(input.id) : null
    const saved = this.saveForAccounts(input)
    await Promise.all(saved.map(async (workflow) => {
      if (workflow.id === previous?.id && workflow.workflowId === previous.workflowId &&
        workflow.accountId === previous.accountId && workflow.kind === (previous.kind ?? 'video')) return
      await this.inspect(workflow.id, credentials.get(workflow.accountId!)!)
    }))
    return this.list()
  }
  remove(id: string): Workflow[] { if (this.get(id).provider === 'comfyui') this.local?.removeWorkflow(id); else this.repository.remove(id); return this.list() }
  saveApplication(raw: SaveWorkflowApplication): Workflow[] {
    const input = saveWorkflowApplicationSchema.parse(raw)
    const workflow = this.get(input.id)
    if (workflow.provider === 'comfyui') { this.local?.saveApplication(input); return this.list() }
    if (!workflow.form || workflow.kind !== 'audio' || workflow.checkedAt !== input.expectedCheckedAt || (workflow.application?.updatedAt ?? null) !== input.expectedUpdatedAt) throw new Error('工作流或应用配置已更新，请重新打开编辑')
    if (input.fields.length !== workflow.form.fields.length || new Set(input.fields.map((field) => field.key)).size !== input.fields.length) throw new Error('请配置全部输入字段且不要重复')
    for (const field of workflow.form.fields) {
      const configured = input.fields.find((item) => item.key === field.key)
      if (!configured || typeof configured.defaultValue !== typeof field.defaultValue) throw new Error('默认值类型与原字段不一致')
      if (field.type !== 'text' && configured.control !== 'native' || field.type === 'text' && configured.control === 'native') throw new Error('控件类型与原字段不一致')
      if ((field.type === 'audio' || field.type === 'image') && configured.visibility === 'fixed') throw new Error('素材输入不能隐藏为固定参数')
    }
    const previousTime = Date.parse(workflow.application?.updatedAt || '')
    const updatedAt = new Date(Math.max(Date.now(), Number.isFinite(previousTime) ? previousTime + 1 : 0)).toISOString()
    this.repository.save({ ...workflow, application: { fields: input.fields, updatedAt, needsReview: false } })
    return this.list()
  }
  async inspect(id: string, credential: string): Promise<Workflow[]> {
    const original = this.get(id)
    if (original.provider === 'comfyui') { await this.local?.inspectWorkflow(id); return this.list() }
    if (original.kind === 'image') throw new Error('图片工作流模式已停用，原配置和历史记录保留')
    try {
      const video = (original.kind ?? 'video') === 'video'
      const capabilities = video ? await this.gateway.inspect(original.workflowId, credential) : null
      const form = video ? null : await this.gateway.inspectForm?.(original.workflowId, credential)
      if (!video && !form) throw new Error('工作流表单识别不可用')
      const current = this.list().find((entry) => entry.id === id)
      if (current?.workflowId === original.workflowId && current.accountId === original.accountId && (current.kind ?? 'video') === (original.kind ?? 'video')) {
        const changed = JSON.stringify(current.form?.fields) !== JSON.stringify(form?.fields)
        const application = !form ? null : changed && current.form ? reconcileWorkflowApplication(form, current.application, current.form) : current.application ?? initialWorkflowApplication(original.workflowId, form)
        this.repository.save({ ...current, application, capabilities, form: form ?? null, checkedAt: new Date().toISOString(), error: '' })
      }
    } catch (error) {
      const current = this.list().find((entry) => entry.id === id)
      if (current?.workflowId === original.workflowId && current.accountId === original.accountId && (current.kind ?? 'video') === (original.kind ?? 'video')) this.repository.save({ ...current, capabilities: null, error: error instanceof WorkflowInspectionError ? error.message : '检测失败，请核对工作流 ID、账号权限或网络' })
    }
    return this.list()
  }
}
