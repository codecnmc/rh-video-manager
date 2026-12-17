import { defaultMcpName, mcpNameSchema } from '@contracts/mcp'
import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faCloud, faDownload, faServer, faCheck, faArrowRight, faFolderOpen, faPlug, faCircleNotch } from '@fortawesome/free-solid-svg-icons'
import { initialWorkflows, initializeSourceSchema, type InitializationStatus, type InitializeSource, type InitializationIntegrationResult } from '@contracts/initialization'
import { comfySourceSchema, type ComfySource } from '@contracts/generation-sources'
import { builtinSkillIdSchema, type BuiltinSkillId } from '@contracts/skills'
import { defaultSidebarModules, sidebarModuleLabels, sidebarModuleSchema, type SidebarModule } from '@contracts/settings'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { CheckboxField } from '@/components/ui/checkbox-field'
import { SelectField, SelectOption } from '@/components/ui/select-field'
import { desktop, unwrap } from '@/shared/lib/desktop'
import './initialization.css'

const skillLabels: Record<BuiltinSkillId, string> = { 'workbench-storyboard': '导演分镜', 'workbench-h3-prompts': 'H3 视频提示词', 'workbench-editing': '素材复核与剪辑', 'workbench-mcp': '工作台 MCP', 'jianying-draft-editor': '剪映草稿剪辑' }
type RunningHubInput = Extract<InitializeSource, { provider: 'runninghub' }>
const stepTitles = ['选择生成来源', '配置并校验', 'MCP 与 Skill', '菜单与数据目录']

export function InitializationWindow() {
  const [status, setStatus] = useState<InitializationStatus | null>(null)
  const [step, setStep] = useState(0)
  const installed = useQuery({ queryKey: ['installed-skills'], enabled: step === 2,
    queryFn: async () => unwrap(await desktop().installedBuiltinSkills()), retry: false })
  const [provider, setProvider] = useState<'runninghub' | 'comfyui'>('runninghub')
  const [progress, setProgress] = useState('')
  const busy = Boolean(progress)
  const [mcpName, setMcpName] = useState(defaultMcpName)
  const pending = useRef(false)
  const [error, setError] = useState('')
  const [results, setResults] = useState<InitializationIntegrationResult | null>(null)
  const [skills, setSkills] = useState<BuiltinSkillId[]>([...builtinSkillIdSchema.options])
  const [mcp, setMcp] = useState(false)
  const [installMcp, setInstallMcp] = useState(true)
  const [writeEnabled, setWriteEnabled] = useState(false)
  const [minutes, setMinutes] = useState(60)
  const [importDirectory, setImportDirectory] = useState('')
  const [modules, setModules] = useState<SidebarModule[]>([...defaultSidebarModules])
  const rh = useForm<RunningHubInput>({ resolver: zodResolver(initializeSourceSchema.options[0]), defaultValues: {
    provider: 'runninghub', accountId: null, name: '我的 RunningHub', apiKey: '', voiceClone: true, voiceDesign: true
  } })
  const comfy = useForm<ComfySource>({ resolver: zodResolver(comfySourceSchema), defaultValues: {
    id: crypto.randomUUID(), name: '本地 ComfyUI', address: 'http://127.0.0.1:8188', enabled: true, workflows: []
  } })
  const localWorkflows = comfy.watch('workflows') ?? []
  async function refreshStatus(restore = false) {
    const next = unwrap(await desktop().initializationStatus())
    setStatus(next)
    if (next.accountId) {
      rh.setValue('accountId', next.accountId)
      const pool = unwrap(await desktop().listAccounts())
      const account = pool.accounts.find((item) => item.id === next.accountId)
      if (account) rh.setValue('name', account.name)
    }
    if (restore) {
      setMcpName(next.mcpName)
      setProvider(next.provider ?? 'runninghub')
      if (next.sidebarModules) setModules(next.sidebarModules)
      if (next.dataDirectoryError) setStep(3)
    }
    if (restore && next.sourceId) {
      const sources = unwrap(await desktop().generationSources())
      const source = sources.sources.find((item) => item.id === next.sourceId)
      if (source) comfy.reset(source)
    }
    return next
  }
  useEffect(() => { void refreshStatus(true).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : '初始化状态读取失败')) }, [])
  async function act(action: () => Promise<void>, message = '正在处理…') {
    if (pending.current) return
    pending.current = true
    setProgress(message)
    setError('')
    try {
      // 先绘制加载提示，再开始校验、保存或切换窗口。
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      await action()
    }
    catch (failure) { setError(failure instanceof Error ? failure.message : '操作未完成，请重试') }
    finally { pending.current = false; setProgress('') }
  }
  async function validateSource(input: InitializeSource) {
    await act(async () => {
      try { unwrap(await desktop().initializeSource(input)) }
      finally { rh.setValue('apiKey', ''); await refreshStatus() }
      setStep(2)
    }, '正在校验连接和工作流…')
  }
  function next() {
    if (step === 0) { setError(''); setStep(1); return }
    if (step === 1) {
      if (provider === 'runninghub') void rh.handleSubmit(validateSource, () => setError('请填写账号名称和 API Key；已保存的账号可留空 Key 重试'))()
      else void comfy.handleSubmit((source) => validateSource({ provider: 'comfyui', source }), () => setError('请检查连接名称、服务地址和工作流名称'))()
    }
    if (step === 2) void act(async () => {
      const name = mcpNameSchema.safeParse(mcp ? mcpName.trim() : defaultMcpName)
      if (!name.success) throw new Error(name.error.issues[0].message)
      if (mcp && writeEnabled && !importDirectory) throw new Error('请先选择允许 MCP 导入素材的目录')
      const result = unwrap(await desktop().initializeIntegrations({ skills, mcp, mcpName: name.data, installMcp: mcp && installMcp, writeEnabled: mcp && writeEnabled, minutes }))
      if (mcp) setMcpName(name.data)
      void installed.refetch()
      setResults(result)
      setStep(3)
    }, '正在配置工具并准备测试草稿…')
    if (step === 3) void act(async () => {
      unwrap(await desktop().completeInitialization({ sidebarModules: modules }))
    }, status?.pendingDataDirectory ? '正在保存设置，即将重启并切换数据目录…' : '正在保存设置并打开工作台…')
  }
  return <main className="initialization-window"><header className="initialization-heading"><span className="muted">首次使用 · 几步即可开始创作</span><h1>欢迎使用羊驼AI影视</h1><p>连接生成服务，选好工具和常用模块，完成后进入工作台。</p></header>
    <ol className="initialization-steps" aria-label="初始化进度">{stepTitles.map((title, index) => <li key={title} aria-current={index === step ? 'step' : undefined} className={index === step ? 'is-current' : index < step ? 'is-complete' : ''}><span>{index < step ? <FontAwesomeIcon icon={faCheck} /> : index + 1}</span>{title}</li>)}</ol>
    <section key={step} className="initialization-body" aria-busy={busy}><h2>{stepTitles[step]}</h2><fieldset disabled={busy || !status}>
      {step === 0 && <><p className="muted">你准备在哪里生成视频？以后也可以在工作流中添加其他来源。</p><div className="initialization-provider-options">
        <Button variant="unstyled" className={`initialization-provider ${provider === 'runninghub' ? 'selected' : ''}`} aria-pressed={provider === 'runninghub'} onClick={() => setProvider('runninghub')}><FontAwesomeIcon icon={faCloud} /><strong>RunningHub</strong><span>填写名称和 API Key，自动配置三个工作流</span></Button>
        <Button variant="unstyled" className={`initialization-provider ${provider === 'comfyui' ? 'selected' : ''}`} aria-pressed={provider === 'comfyui'} onClick={() => setProvider('comfyui')}><FontAwesomeIcon icon={faServer} /><strong>本地 ComfyUI</strong><span>连接本机或局域网服务，导入 API 工作流</span></Button></div></>}
      {step === 1 && (provider === 'runninghub' ? <form onSubmit={(event) => { event.preventDefault(); next() }} className="initialization-form">
        <label htmlFor="setup-account-name">账号名称<Input id="setup-account-name" maxLength={100} {...rh.register('name')} /></label>
        <label htmlFor="setup-api-key">API Key<Input id="setup-api-key" type="password" autoComplete="new-password" spellCheck={false} placeholder={status?.accountId ? '已加密保存，留空可重新校验；填写可替换' : '从 RunningHub 账号设置中复制'} {...rh.register('apiKey')} /></label>
        <p className="muted">账号标识自动生成。API Key 仅加密保存在本机。</p><h3>自动配置工作流</h3>
        <div className="initialization-workflows">{initialWorkflows.map((workflow) => <label key={workflow.workflowId} className="check-field"><CheckboxField checked={workflow.required || (workflow.name === '声音克隆' ? rh.watch('voiceClone') : rh.watch('voiceDesign'))} disabled={workflow.required}
          onChange={(event) => rh.setValue(workflow.name === '声音克隆' ? 'voiceClone' : 'voiceDesign', event.target.checked)} /><span><strong>{workflow.name}{workflow.required ? '（必选）' : ''}</strong><small>{workflow.workflowId}</small></span></label>)}</div>
        <p className="muted">声音工作流已内置应用表单和默认参数，校验通过后直接使用。</p><button type="submit" hidden /></form>
        : <div className="initialization-form"><label htmlFor="setup-comfy-name">连接名称<Input id="setup-comfy-name" {...comfy.register('name')} /></label><label htmlFor="setup-comfy-address">服务地址<Input id="setup-comfy-address" placeholder="http://127.0.0.1:8188" {...comfy.register('address')} /></label>
          <div className="pane-toolbar"><h3>视频工作流</h3><div className="button-row">
            <Button type="button" variant="outline" onClick={() => void act(async () => {
              unwrap(await desktop().exportWorkflowTemplate('accelerated'))
            }, '正在保存加速版工作流…')}><FontAwesomeIcon icon={faDownload} />下载加速版</Button>
            <Button type="button" variant="outline" onClick={() => void act(async () => {
              const json = unwrap(await desktop().importComfyWorkflow())
              if (json !== null) comfy.setValue('workflows', [{ id: localWorkflows[0]?.id ?? crypto.randomUUID(), name: localWorkflows[0]?.name ?? 'H3 全能参考', kind: 'video', purpose: 'video', enabled: true, workflow: json }])
            })}>{localWorkflows.length ? '更换 API 工作流' : '导入 API 工作流 JSON'}</Button>
          </div></div>
          <p className="muted">下载加速版后，在 ComfyUI 中打开并配置工作流，导出 API 格式的 JSON，再回到这里导入。</p>{localWorkflows.map((workflow, index) => <div className="initialization-local-workflow" key={workflow.id}><label htmlFor={`setup-workflow-${index}`}>工作流名称<Input id={`setup-workflow-${index}`} {...comfy.register(`workflows.${index}.name`)} /></label><span className="muted">用途：视频 · H3 全能参考 · 已启用</span><p>API 工作流 JSON 已导入</p></div>)}
          <p className="muted">下一步将校验 HTTP、进度连接和工作流节点，不会生成视频。</p></div>)}
      {step === 2 && <div className="initialization-form"><label className="check-field"><CheckboxField checked={mcp} onChange={(event) => setMcp(event.target.checked)} /><strong>开启 MCP，让 Codex 连接工作台</strong></label><p className="muted">仅授权默认项目，默认只读。外部工具可以读取素材和视频草稿。</p>
        {mcp && <div className="initialization-inset">
          <label htmlFor="setup-mcp-name">Codex 连接名称<Input id="setup-mcp-name" maxLength={48} spellCheck={false} value={mcpName} onChange={(event) => setMcpName(event.target.value)} /></label>
          <small className="muted">可使用英文字母、数字、下划线和短横线。测试时请使用独立名称，已有同名连接会保留。</small>
          <label className="check-field"><CheckboxField checked={installMcp} onChange={(event) => setInstallMcp(event.target.checked)} />自动安装到 Codex 配置</label>
          <label htmlFor="setup-mcp-minutes">授权时长<SelectField id="setup-mcp-minutes" value={String(minutes)} onChange={(event) => setMinutes(Number(event.target.value))}><SelectOption value="30">30 分钟</SelectOption><SelectOption value="60">60 分钟</SelectOption><SelectOption value="120">120 分钟</SelectOption><SelectOption value="-1">不限时，关闭或退出软件即失效</SelectOption></SelectField></label>
          <label className="check-field"><CheckboxField checked={writeEnabled} onChange={(event) => setWriteEnabled(event.target.checked)} />允许保存草稿与导入素材</label>{writeEnabled && <><Button variant="outline" onClick={() => void act(async () => { const preferences = unwrap(await desktop().chooseAssetMcpDirectory()); setImportDirectory(preferences.importDirectory) })}><FontAwesomeIcon icon={faFolderOpen} />选择允许导入的素材目录</Button><small>{importDirectory || '尚未授权目录'}</small></>}
          <p className="muted">自动安装会将新连接追加到 Codex 的 config.toml。</p></div>}
        <h3>安装 Skill</h3><p className="muted">{installed.isPending ? '正在检测已安装的技能…' : installed.isError ? '暂时无法读取技能列表，安装时将再次检测。' : '默认全选，已安装的同名技能会自动跳过。'}</p><div className="initialization-skill-options">{builtinSkillIdSchema.options.map((id) => <label className="check-field" key={id}><CheckboxField disabled={installed.data?.includes(id)} checked={installed.data?.includes(id) || skills.includes(id)} onChange={(event) => setSkills((current) => event.target.checked ? [...current, id] : current.filter((item) => item !== id))} />{skillLabels[id]}{installed.data?.includes(id) && <span className="muted">已安装</span>}</label>)}</div><small className="muted">剪映草稿技能的 Python 依赖需另行安装。安装后请在 Codex 中重新打开聊天以加载。</small>
      </div>}
      {step === 3 && <div className="initialization-form">
        {mcp && installMcp && results && !results.mcpInstalled && <p role="alert" className="field-error">{results.messages.at(-1)}</p>}
        <h3>左侧常用模块</h3><div className="initialization-skill-options">{sidebarModuleSchema.options.map((id) => <label className="check-field" key={id}><CheckboxField checked={modules.includes(id)} onChange={(event) => setModules((current) => event.target.checked ? [...current, id] : current.filter((item) => item !== id))} />{sidebarModuleLabels[id]}</label>)}</div><p className="muted">音色设计与声音克隆在已配置对应工作流时显示。以后可在设置 → 显示设置中调整。</p>
        <h3>默认数据目录</h3><div className="initialization-storage"><p>{status?.pendingDataDirectory || status?.dataDirectory}</p><Button variant="outline" disabled={!!status?.pendingDataDirectory} onClick={() => void act(async () => { const path = unwrap(await desktop().chooseInitialDataDirectory()); if (path) await refreshStatus() })}><FontAwesomeIcon icon={faFolderOpen} />选择目录</Button></div>
        {status?.dataDirectoryError && <p className="field-error" role="alert">{status.dataDirectoryError}</p>}
        {status?.pendingDataDirectory && <Button variant="outline" onClick={() => void act(async () => { unwrap(await desktop().cancelInitialDataDirectory()); await refreshStatus() })}>保留当前目录，取消更改</Button>}
        <p className="muted">存放项目、数据库和默认素材。更改后完成初始化会自动重启并切换目录，随后进入工作台。原始数据保留。</p>
        <div className="initialization-inset"><h3>已准备测试草稿</h3><p>默认项目 · 耄耋第一章「石碑报成绩」· 6 秒 · 480P · 两张参考图</p><small className="muted">进入工作台后点击提交生成，可自行验证视频工作流。</small></div>
        {results && <details open><summary>工具安装结果</summary><ul>{results.messages.map((message, index) => <li key={index}>{message}</li>)}</ul></details>}
        {mcp && <details open={!results?.mcpInstalled}><summary><FontAwesomeIcon icon={faPlug} /> 手动连接 Codex 教学</summary><ol><li>点击下方按钮复制连接配置。</li><li>在 Codex 的设置 → MCP 服务器中打开 config.toml。</li><li>在末尾添加「{mcpName}」的配置。若已存在同名连接，请返回上一步换名。</li><li>保存后重新加载连接或重新打开聊天，保持本软件运行。</li></ol><Button variant="outline" onClick={() => void act(async () => { unwrap(await desktop().copyAssetMcpConfig()) })}>复制 MCP 配置</Button></details>}
      </div>}
    </fieldset></section>
    <footer className="initialization-footer"><div role="alert">{error && <p className="field-error">{error}</p>}{!status && !error && <span className="muted">正在读取配置…</span>}</div><div className="button-row"><Button variant="outline" disabled={busy || step === 0} onClick={() => { setError(''); setStep((value) => value - 1) }}>上一步</Button><Button disabled={busy || !status || step === 3 && modules.length === 0} onClick={next}>{busy ? '处理中…' : step === 3 ? status?.pendingDataDirectory ? '完成并切换数据目录' : '完成并进入工作台' : step === 1 ? '校验并下一步' : step === 2 ? '安装并下一步' : '下一步'}<FontAwesomeIcon icon={busy ? faCircleNotch : faArrowRight} spin={busy} /></Button></div></footer>
    {busy && <div className="initialization-progress" role="status"><div><FontAwesomeIcon icon={faCircleNotch} spin />{progress}</div></div>}
  </main>
}
