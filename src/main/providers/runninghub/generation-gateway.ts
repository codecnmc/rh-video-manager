import { directorPrompts } from '../../../shared/director-plan'
import { openAsBlob } from 'node:fs'
import { findCombatSwitches } from './combat-switch'
import { stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { z } from 'zod'
import type { GenerationGateway, GenerationPlan } from '../../modules/jobs'
import { GenerationRejectedError } from '../../modules/jobs'
import type { VideoDraft } from '../../../shared/contracts/video'
import type { ReferenceKind } from '../../../shared/contracts/references'
import { inspectWorkflowPreview, outputLabel } from './workflow-preview'
import { parseTaskConsumption } from './task-consumption'
import { prepareNativeH3Graph, type NativeH3MediaBinding } from './native-h3'
import { prepareDirectorGraph } from './director-h3'

const nodeSchema = z.object({ class_type: z.string().max(200), inputs: z.record(z.string(), z.unknown()) }).passthrough()
const graphSchema = z.record(z.string().min(1).max(100), nodeSchema).refine((graph) => Object.keys(graph).length <= 5000)
const envelopeSchema = z.object({ code: z.number(), data: z.unknown() })
const linkSchema = z.tuple([z.string(), z.number().int().nonnegative()])
const uploadSchema = z.object({ fileName: z.string().min(1).max(1000).refine((value) =>
  !value.includes('\\') && !value.startsWith('/') && !value.includes(':') && !value.split('/').some((part) => part === '..' || part === '.'), '上传文件路径无效') })
const formats: Record<ReferenceKind, readonly string[]> = {
  image: ['.jpg', '.jpeg', '.png', '.webp'], video: ['.mp4', '.avi', '.mov', '.mkv'], audio: ['.mp3', '.wav', '.flac']
}

export async function request(path: string, credential: string, body: NonNullable<RequestInit['body']>, json: boolean, timeout = 20000): Promise<unknown> {
  const response = await fetch(`https://www.runninghub.cn${path}`, { method: 'POST', redirect: 'error',
    headers: { Authorization: `Bearer ${credential}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
    body, signal: AbortSignal.timeout(timeout) })
  if (!response.ok || !response.body) throw new Error(`RunningHub 请求失败（HTTP ${response.status}）`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > 2 * 1024 * 1024) { await reader.cancel(); throw new Error('RunningHub 响应过大') }
      chunks.push(next.value)
    }
  } finally { reader.releaseLock() }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

type Graph = z.infer<typeof graphSchema>

const promptTipsSchema = z.object({
  outputs_to_execute: z.array(z.union([z.string(), z.number()]).transform(String)).optional(),
  node_errors: z.record(z.string(), z.unknown()).nullish()
})

// 受理成功也可能只安排部分出口。只保存本地生成的诊断摘要，回执解析失败不能改变受理结果。
function directorOutputWarning(raw: unknown, graph: Graph): string | undefined {
  let value = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw) as unknown } catch { return }
  }
  const tips = promptTipsSchema.safeParse(value)
  if (!tips.success) return
  const scheduled = tips.data.outputs_to_execute
  const missing: string[] = []
  const invalid = new Set<string>()
  for (const [id, node] of Object.entries(graph)) {
    if (scheduled && node.class_type === 'SaveVideo' && !scheduled.includes(id)) {
      const prefix = String(node.inputs.filename_prefix).replaceAll('\\', '/').split('/').at(-1)
      const label = outputLabel(prefix)
      if (label) missing.push(label)
    }
    if (!Object.hasOwn(tips.data.node_errors ?? {}, id)) continue
    switch (node.class_type) {
      case 'LatentUpscaleModelLoader': invalid.add('放大模型加载'); break
      case 'MiniMaxH3LatentUpscaleWithModel': invalid.add('H3 画面放大'); break
      case 'SplitSigmas': invalid.add('二采步数切分'); break
      case 'ComfySwitchNode': invalid.add('分支选择'); break
      case 'SamplerCustomAdvanced': invalid.add('采样'); break
      case 'SaveVideo': invalid.add('视频保存'); break
      default: invalid.add('工作流输入')
    }
  }
  const messages: string[] = []
  if (missing.length) messages.push(`RH 受理清单未列出${missing.join('、')}`)
  if (invalid.size) messages.push(`${[...invalid].join('、')}节点校验失败`)
  return messages.join('。') || undefined
}

function withoutNotifications(graph: Graph): Graph {
  const notifications = new Set(Object.keys(graph).filter((id) => graph[id]!.class_type === 'Notif-Webhook'))
  for (const node of Object.values(graph)) {
    if (/notif|webhook/i.test(node.class_type) && node.class_type !== 'Notif-Webhook') throw new Error('工作流包含未适配的通知节点，请先在线上移除通知配置')
    for (const [field, value] of Object.entries(node.inputs)) {
      let link = linkSchema.safeParse(value)
      const seen = new Set<string>()
      while (link.success && notifications.has(link.data[0])) {
        const [id, slot] = link.data
        if (seen.has(id) || slot !== 0) throw new Error('通知节点连接无法安全旁路')
        seen.add(id)
        const source = graph[id]!.inputs.any
        node.inputs[field] = source
        link = linkSchema.safeParse(source)
        if (!link.success) throw new Error('通知节点缺少可旁路的上游输入')
      }
    }
  }
  // 仅修改本次内存副本：移除通知输出并旁路透传连接，不改线上模板或用户原文件。
  for (const id of notifications) delete graph[id]
  return graph
}

export function prepareH3Graph(response: unknown, draft: VideoDraft, workflowId?: string): { graph: Graph; nodeId: string; previewDefinition: string; applyNativeMedia?: NativeH3MediaBinding } {
  const envelope = envelopeSchema.parse(response)
  if (envelope.code !== 0) throw new Error(`线上工作流读取失败（平台码 ${envelope.code}）`)
  const prompt = z.object({ prompt: z.string().max(2 * 1024 * 1024) }).parse(envelope.data).prompt
  const graph = withoutNotifications(graphSchema.parse(JSON.parse(prompt) as unknown))
  if (draft.director) {
    const { samplingLabels, ...binding } = prepareDirectorGraph(graph, draft, workflowId)
    const preview = inspectWorkflowPreview({ code: 0, data: { prompt: JSON.stringify(graph) } })
    if (preview.capabilities.unclassifiedOutputs || !preview.capabilities.final) throw new Error('线上导演台输出角色不完整')
    return { graph, ...binding, previewDefinition: JSON.stringify({ ...preview, samplingLabels }) }
  }
  const combatSwitches = findCombatSwitches(graph)
  if (combatSwitches.length > 1 || draft.combatEnabled && combatSwitches.length !== 1) throw new Error('当前工作流没有唯一可识别的武打开关，请检查所调度账号的默认工作流')
  for (const node of combatSwitches) node.inputs.switch = draft.combatEnabled ?? false
  const candidates = Object.entries(graph).filter(([, node]) => node.class_type === 'FeiHouEasyH3RH' || node.class_type === 'MiniMaxH3ReferenceToVideo')
  if (candidates.length !== 1) throw new Error('线上工作流须包含一个受支持的 FeiHouEasyH3RH 或 MiniMaxH3ReferenceToVideo 全能参考节点')
  const [nodeId, node] = candidates[0]!
  if (node.class_type === 'MiniMaxH3ReferenceToVideo') {
    const applyNativeMedia = prepareNativeH3Graph(graph, nodeId, draft)
    return { graph, nodeId, applyNativeMedia, previewDefinition: JSON.stringify(inspectWorkflowPreview({ code: 0, data: { prompt: JSON.stringify(graph) } })) }
  }
  const mode = node.inputs.mode
  if (typeof mode !== 'string' || !['reference', 'reference-to-video', '参考生视频'].includes(mode.toLowerCase())) throw new Error('请将线上 H3 工作流设置为全能参考模式')
  for (const field of ['prompt', 'resolution', 'aspect_ratio', 'reference_mention_mode']) {
    if (typeof node.inputs[field] !== 'string') throw new Error('线上 H3 输入协议不兼容：存在缺失或外部连接的参数')
  }
  if (typeof node.inputs.seconds !== 'number' || typeof node.inputs.prompt_optimizer_enabled !== 'boolean') throw new Error('线上 H3 时长或提示词优化字段类型不兼容')
  if (!['index', 'by index'].includes(String(node.inputs.reference_mention_mode).toLowerCase())) throw new Error('请将线上 H3 引用模式设置为按编号引用')
  if (node.inputs.production_shot || node.inputs.refmods) throw new Error('当前全能参考适配不支持制作包或 RefMod 外部输入')
  for (const [field, value] of Object.entries(node.inputs)) {
    if (/^media_(?:type_|trim_)?\d+$/.test(field)) {
      if (typeof value !== 'string') throw new Error('线上 H3 包含外部媒体连接，不能混用本地参考素材')
      node.inputs[field] = ''
    }
  }
  Object.assign(node.inputs, { prompt: draft.prompt, seconds: draft.duration, resolution: draft.resolution,
    aspect_ratio: draft.aspectRatio, prompt_optimizer_enabled: false, reference_text_only: false })
  if ('audio_duration_auto' in node.inputs) {
    const value = node.inputs.audio_duration_auto
    if (typeof value !== 'boolean' && typeof value !== 'string') throw new Error('线上 H3 自动时长字段不兼容')
    node.inputs.audio_duration_auto = typeof value === 'boolean' ? false : value === 'Off' ? 'Off' : 'off'
  }
  // ComfyUI 原生 ResolutionSelector 的枚举来自上游协议；保持一采/二采画幅一致。
  const ratios = { '16:9': '16:9 (Widescreen)', '9:16': '9:16 (Portrait Widescreen)', '1:1': '1:1 (Square)' }
  for (const candidate of Object.values(graph)) {
    if (candidate.class_type !== 'ResolutionSelector') continue
    if (typeof candidate.inputs.aspect_ratio !== 'string' || typeof candidate.inputs.megapixels !== 'number') throw new Error('线上二采画布参数存在外部连接，当前不能覆盖')
    candidate.inputs.aspect_ratio = ratios[draft.aspectRatio]
    candidate.inputs.megapixels = draft.resolution === '480P' ? 0.4 : draft.resolution === '720P' ? 0.9 : 2.0
  }
  const previewDefinition = JSON.stringify(inspectWorkflowPreview({ code: 0, data: { prompt: JSON.stringify(graph) } }))
  return { graph, nodeId, previewDefinition }
}

// 仅重试只读模板请求。错误信息限状态码和已知错误类别，避免返回响应正文或签名地址。
async function readWorkflow(workflowId: string, credential: string): Promise<unknown> {
  const body = JSON.stringify({ apiKey: credential, workflowId })
  for (let attempt = 0; ; attempt++) {
    try {
      return await request('/api/openapi/getJsonApiFormat', credential, body, true)
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const timeout = error instanceof Error && error.name === 'TimeoutError'
      const transient = timeout || error instanceof TypeError || /HTTP 50[234]/.test(message)
      if (attempt === 0 && transient) continue
      if (timeout) throw new Error('读取线上工作流超时，重试后仍未收到完整响应')
      if (error instanceof SyntaxError) throw new Error('线上工作流接口返回了无效 JSON')
      if (/^RunningHub (请求失败（HTTP \d{3}）|响应过大)$/.test(message)) throw new Error('读取线上工作流失败，' + message)
      throw new Error('连接 RunningHub 工作流接口失败，请检查网络连接')
    }
  }
}

function validateGraph(response: unknown, draft: VideoDraft, workflowId: string) {
  try {
    return prepareH3Graph(response, draft, workflowId)
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issue = error.issues[0]
      const field = issue?.path.filter(key => /^(code|data|prompt|inputs|class_type|\d{1,12})$/.test(String(key))).join('.')
      throw new Error(`线上工作流格式校验失败（${field || '工作流结构'}，${issue?.code ?? '格式错误'}）`)
    }
    if (error instanceof SyntaxError) throw new Error('线上工作流的节点图 JSON 无法解析')
    if (error instanceof Error && /^(请|线上|工作流|通知|当前|长镜头|自动终止|续写|缺少长镜头)/.test(error.message)) throw error
    throw new Error(`线上工作流已读取，处理${draft.resolution}节点图时发生内部错误`)
  }
}

export class RunningHubGenerationGateway implements GenerationGateway {
  async queryConsumption(taskId: string, credential: string) {
    try {
      z.string().regex(/^\d{8,30}$/).parse(taskId)
      const response = envelopeSchema.parse(await request('/task/openapi/outputs', credential,
        JSON.stringify({ apiKey: credential, taskId }), true))
      if (response.code !== 0) throw new Error('费用尚不可用')
      return parseTaskConsumption(response.data)
    } catch { throw new Error('费用查询失败，请检查原账号权限或平台结果有效期；兼容接口可能已停用，未重新生成') }
  }

  async inspectPreview(workflowId: string, credential: string): Promise<string> {
    try {
      return JSON.stringify(inspectWorkflowPreview(await request('/api/openapi/getJsonApiFormat', credential,
        JSON.stringify({ apiKey: credential, workflowId }), true)))
    } catch { throw new Error('线上工作流输出角色读取失败，请核对原账号权限和网络；未重新生成') }
  }

  async recheckWorkflow(workflowId: string, credential: string, draft: VideoDraft): Promise<void> {
    const response = await readWorkflow(workflowId, credential)
    try {
      validateGraph(response, draft, workflowId)
    } catch (error) {
      const director = draft.director
      if (director?.mode !== 'long' || !(error instanceof Error)) throw error
      // 每次从同一份 API JSON 重新解析，只改变一个参数，不创建任务。
      const results = [error.message]
      function compare(label: string, alternative: VideoDraft) {
        try {
          validateGraph(response, alternative, workflowId)
          results.push(label + '校验通过')
        } catch {
          results.push(label + '校验失败')
        }
      }
      if (draft.resolution !== '480P') compare('仅改为 480P', { ...draft, resolution: '480P' })
      if (director.secondPass !== false) compare('仅关闭二采', { ...draft, director: { ...director, secondPass: false } })
      if (director.autoStop) compare('仅关闭自动终止', { ...draft, director: { ...director, autoStop: false } })
      throw new Error(results.join('。'))
    }
  }

  async prepare(workflowId: string, credential: string, draft: VideoDraft): Promise<GenerationPlan> {
    const prepared = validateGraph(await readWorkflow(workflowId, credential), draft, workflowId)
    const plan: GenerationPlan = { previewDefinition: prepared.previewDefinition,
      async upload(path, kind) {
        if (!formats[kind].includes(extname(path).toLowerCase())) throw new Error('参考素材格式不受 RunningHub 上传接口支持')
        try {
          const info = await stat(path)
          const maximum = { image: 10, video: 200, audio: 50 }[kind] * 1024 * 1024
          if (!info.isFile() || !info.size || info.size > maximum) throw new Error('素材大小不受支持')
          const form = new FormData()
          form.append('file', await openAsBlob(path), `reference${extname(path).toLowerCase()}`)
          const envelope = envelopeSchema.parse(await request('/openapi/v2/media/upload/binary', credential, form, false, 120000))
          if (envelope.code !== 0) throw new Error('上传失败')
          return uploadSchema.parse(envelope.data).fileName
        } catch { throw new Error('参考素材上传失败，请检查文件、大小、账号权限和网络；未提交生成') }
      },
      async create(media) {
        const ordered = [...media].sort((left, right) => {
          const kinds = { image: 0, video: 1, audio: 2 }
          return kinds[left.reference.kind] - kinds[right.reference.kind] || Number(left.reference.label.match(/\d+/)?.[0]) - Number(right.reference.label.match(/\d+/)?.[0])
        })
        // H3 按每类素材的数组顺序重新编号；仅改任务副本中的标签，不更改草稿原文。
        const counters = { image: 0, video: 0, audio: 0 }
        const names = { image: 'Picture', video: 'Video', audio: 'Audio' }
        const remap = new Map<string, string>()
        for (const { reference } of ordered) remap.set(reference.label, `<${names[reference.kind]} ${++counters[reference.kind]}>`)
        const remapPrompt = (text: string) => text.replace(/<(Picture|Video|Audio) [1-9]\d*>/g, (label) => remap.get(label) ?? label)
        const prompt = remapPrompt(draft.prompt)
        if (prepared.applyNativeMedia) {
          const later = directorPrompts(draft).slice(1).map(remapPrompt)
          try { prepared.applyNativeMedia(ordered, prompt, later[0], later.slice(1)) }
          catch (error) { throw new GenerationRejectedError(error instanceof Error ? error.message : '原生 H3 媒体映射失败，未提交生成') }
        } else {
          prepared.graph[prepared.nodeId]!.inputs.prompt = prompt
          prepared.graph[prepared.nodeId]!.inputs.embedded_media_json = JSON.stringify(ordered.map(({ reference, filename }) => ({
            filename, media_type: reference.kind, audio_trim: ''
          })))
        }
        // 不传 retainSeconds、webhookUrl、个人队列或额外模型请求；不自动重试付费创建。
        const response = envelopeSchema.parse(await request('/task/openapi/create', credential, JSON.stringify({
          apiKey: credential, workflowId, workflow: JSON.stringify(prepared.graph), nodeInfoList: [], instanceType: draft.instance
        }), true, 60000))
        if (response.code !== 0) {
          if (z.object({ taskId: z.string().min(1) }).safeParse(response.data).success) throw new Error('平台受理状态冲突')
          if (draft.director) {
            const rejected = z.object({ promptTips: z.unknown().optional() }).safeParse(response.data)
            const warning = directorOutputWarning(rejected.data?.promptTips ?? response.data, prepared.graph)
            if (warning) throw new GenerationRejectedError(`平台拒绝创建任务（业务码 ${response.code}），${warning}`)
          }
          throw new GenerationRejectedError(`平台拒绝创建任务（业务码 ${response.code}），请检查额度、账号权限或工作流输入`)
        }
        const accepted = z.object({ taskId: z.string().regex(/^\d{8,30}$/), promptTips: z.unknown().optional() }).parse(response.data)
        if (draft.director && accepted.promptTips) {
          const warning = directorOutputWarning(accepted.promptTips, prepared.graph)
          if (warning) plan.outputWarning = warning
        }
        return accepted.taskId
      }
    }
    return plan
  }
}
