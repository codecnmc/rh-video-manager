import { z } from 'zod'
import { findCombatSwitches } from './combat-switch'
import type { PreviewCapabilities } from '../../../shared/contracts/preview'

type VideoKind = 'draft' | 'final' | 'segment'

export interface WorkflowPreviewDefinition {
  samplingNodes: string[]
  samplingLabels?: Record<string, string> | undefined
  videoOutputs: { nodeId: string; kind: VideoKind; prefix: string }[]
  capabilities: PreviewCapabilities
}

export const workflowPreviewDefinitionSchema = z.object({
  samplingNodes: z.array(z.string().min(1).max(100)).max(5000),
  samplingLabels: z.record(z.string().max(100), z.string().max(40)).optional(),
  videoOutputs: z.array(z.object({ nodeId: z.string().min(1).max(100), kind: z.enum(['draft', 'final', 'segment']), prefix: z.string().min(1).max(256) })).max(5000),
  capabilities: z.object({ status: z.literal('ready'), sampling: z.boolean(), draft: z.boolean(), final: z.boolean(),
    combat: z.boolean().optional(), partCount: z.number().int().min(2).max(26).optional(), firstPassOnly: z.boolean().optional(), stopAfterFinalDownload: z.boolean().optional(), unclassifiedOutputs: z.number().int().nonnegative() })
}) satisfies z.ZodType<WorkflowPreviewDefinition>

const responseSchema = z.object({ code: z.number(), data: z.object({ prompt: z.string().min(1).max(2 * 1024 * 1024) }) })
const graphSchema = z.record(z.string().min(1).max(100), z.object({
  class_type: z.string().max(200), inputs: z.record(z.string(), z.unknown())
})).refine((graph) => Object.keys(graph).length <= 5000)

type WorkflowGraph = z.infer<typeof graphSchema>
const nodeLinkSchema = z.tuple([z.string(), z.number().int().nonnegative()])

function linkedNode(graph: WorkflowGraph, value: unknown, slot: number) {
  const link = nodeLinkSchema.safeParse(value)
  return link.success && link.data[1] === slot ? graph[link.data[0]] : undefined
}

function isNativeH3VideoOutput(graph: WorkflowGraph, inputs: WorkflowGraph[string]['inputs']): boolean {
  const video = linkedNode(graph, inputs.video, 0)
  if (video?.class_type !== 'CreateVideo') return false
  const decode = linkedNode(graph, video.inputs.images, 0)
  if (decode?.class_type !== 'VAEDecode') return false
  const sampler = linkedNode(graph, decode.inputs.samples, 0)
  if (sampler?.class_type !== 'SelfLiftH3Sampler') return false
  const reference = linkedNode(graph, sampler.inputs.positive, 0)
  const latent = nodeLinkSchema.safeParse(sampler.inputs.latent_image)
  const positive = nodeLinkSchema.safeParse(sampler.inputs.positive)
  if (reference?.class_type !== 'MiniMaxH3ReferenceToVideo' || !latent.success || !positive.success
    || latent.data[0] !== positive.data[0] || latent.data[1] !== 1) return false
  if (video.inputs.audio !== undefined) {
    const audio = linkedNode(graph, video.inputs.audio, 0)
    if (audio?.class_type !== 'VAEDecodeAudio') return false
    const audioSamples = nodeLinkSchema.safeParse(audio.inputs.samples)
    const videoSamples = nodeLinkSchema.safeParse(decode.inputs.samples)
    if (!audioSamples.success || !videoSamples.success || audioSamples.data[0] !== videoSamples.data[0]
      || audioSamples.data[1] !== videoSamples.data[1]) return false
  }
  return true
}

function prefixPattern(prefix: string): string | null {
  // 只展开日期数字占位符，不执行 ComfyUI 表达式，也不接纳任意正则。
  let valid = true
  const parts = prefix.split(/(%date:[^%]*%)/g).map((part) => {
    if (!part.startsWith('%date:')) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const format = part.slice(6, -1)
    if (!format || format.replace(/yyyy|yy|MM|dd|hh|HH|mm|ss|SSS|[-_ .]/g, '')) { valid = false; return '' }
    return format.replace(/yyyy|yy|MM|dd|hh|HH|mm|ss|SSS|[-_ .]/g, (token) =>
      /^[A-Za-z]+$/.test(token) ? `\\d{${token.length}}` : token === '.' ? '\\.' : token)
  })
  const literal = prefix.replace(/%date:[^%]*%/g, '')
  return valid && !/[%$\[\]{}]/.test(literal) ? parts.join('') : null
}

export const singleOutputs = {
  selected: 'H3V3_Single_Minimax_H3_Selected__WB_STOP_AFTER_FINAL_V1',
  first: 'H3V3_Single_Minimax_H3_First__WB_STOP_AFTER_FINAL_V1',
  second: 'H3V3_Single_Minimax_H3_Upscale_HD__WB_STOP_AFTER_FINAL_V1'
}
const directorOutputs = new Map<string, { kind: VideoKind; label: string }>([
  ['H3V3_Single_Minimax_H3_First', { kind: 'final', label: '一采成片' }],
  ['H3V3_AB_FULL_Minimax_H3_First_JOIN', { kind: 'final', label: '完整长镜头' }],
  ['H3V3_AB_FULL_Minimax_H3_First_JOIN__WB_STOP_AFTER_FINAL_V1', { kind: 'final', label: '完整长镜头' }],
  ['H3V3_AB_FULL_Minimax_H3_Upscale_JOIN__WB_STOP_AFTER_FINAL_V1', { kind: 'final', label: '完整长镜头' }],
  [singleOutputs.selected, { kind: 'final', label: '选定成片' }],
  [singleOutputs.first, { kind: 'final', label: '一采成片' }],
  [singleOutputs.second, { kind: 'final', label: '二采成片' }],
  ['H3V3_Single_Minimax_H3_DRAFT', { kind: 'draft', label: '一采低清' }],
  ['H3V3_Single_Minimax_H3_Upscale_HD', { kind: 'final', label: '二采成片' }],
  ['H3V3_AB_A_Minimax_H3_DRAFT', { kind: 'draft', label: 'A 段一采' }],
  ['H3V3_AB_A_Minimax_H3_Upscale_HD', { kind: 'segment', label: 'A 段二采' }],
  ['H3V3_AB_B_Minimax_H3_DRAFT', { kind: 'segment', label: 'B 段一采' }],
  ['H3V3_AB_B_Minimax_H3_Upscale_HD', { kind: 'segment', label: 'B 段二采' }],
  ['H3V3_AB_FULL_Minimax_H3_Upscale_JOIN', { kind: 'final', label: '完整长镜头' }]
])
for (const prefix of ['MotionV2_', 'MotionV3_']) {
  for (const name of 'ABC') {
    directorOutputs.set(prefix + name, { kind: 'segment', label: name + ' 段' })
  }
  directorOutputs.set(prefix + 'FULL', { kind: 'final', label: '完整长镜头' })
}
for (const name of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
  directorOutputs.set('H3V3_AB_' + name + '_Minimax_H3_DRAFT', { kind: 'segment', label: name + ' 段一采' })
  directorOutputs.set('H3V3_AB_' + name + '_Minimax_H3_Upscale_HD', { kind: 'segment', label: name + ' 段二采' })
}
for (const mode of ['Head', 'Tail', 'Bridge']) {
  directorOutputs.set('H3V3_' + mode + '_N_Minimax_H3_Selected', { kind: 'segment', label: '新增段' })
  for (const suffix of ['First_JOIN', 'First_JOIN__WB_STOP_AFTER_FINAL_V1', 'Upscale_JOIN__WB_STOP_AFTER_FINAL_V1']) {
    directorOutputs.set('H3V3_' + mode + '_FULL_Minimax_H3_' + suffix, { kind: 'final', label: '拼接成片' })
  }
  directorOutputs.set(`H3V3_${mode}_N_Minimax_H3_DRAFT`, { kind: 'draft', label: '新增段一采' })
  directorOutputs.set(`H3V3_${mode}_N_Minimax_H3_Upscale_HD`, { kind: 'segment', label: '新增段二采' })
  directorOutputs.set(`H3V3_${mode}_FULL_Minimax_H3_Upscale_JOIN`, { kind: 'final', label: '拼接成片' })
}

export function outputLabel(prefix: string | undefined) {
  if (!prefix) return undefined
  const known = directorOutputs.get(prefix)?.label
  if (known) return known
  const ferry = /^Ferry35_([ABC])_(Draft|Selected|HD)$/.exec(prefix)
  if (ferry) return `${ferry[1]} 段${ferry[2] === 'Draft' ? '一采' : '二采'}`
  if (prefix === 'Ferry35_FULL_ABC') return '完整长镜头'
  return undefined
}

function kindForPrefix(prefix: string): VideoKind | null {
  if (/^Ferry35_[ABC]_(Draft|Selected|HD)$/.test(prefix)) return 'segment'
  if (prefix === 'Ferry35_FULL_ABC') return 'final'
  const director = directorOutputs.get(prefix)
  if (director) return director.kind
  return /_Minimax_H3_Upscale(?:_|$)/.test(prefix) ? 'final'
    : /_Minimax_H3(?:_|$)/.test(prefix) && !prefix.includes('_Minimax_H3_Upscale') ? 'draft' : null
}

export function restoreWorkflowPreviewDefinition(value: unknown): WorkflowPreviewDefinition {
  const definition = workflowPreviewDefinitionSchema.parse(value)
  // 旧解析器曾将无尾下划线的 Upscale 错存为 draft；只按原快照的明确前缀纠正，不读取当前线上图。
  const videoOutputs = definition.videoOutputs.map((output) => ({ ...output, kind: kindForPrefix(output.prefix) ?? output.kind }))
  return { ...definition, videoOutputs, capabilities: { ...definition.capabilities,
    draft: videoOutputs.some((output) => output.kind === 'draft'), final: videoOutputs.some((output) => output.kind === 'final') } }
}

export function inspectWorkflowPreview(response: unknown): WorkflowPreviewDefinition {
  const envelope = responseSchema.parse(response)
  if (envelope.code !== 0) throw new Error('无法获取线上工作流')
  const graph = graphSchema.parse(JSON.parse(envelope.data.prompt) as unknown)
  const samplingNodes: string[] = []
  const videoOutputs: WorkflowPreviewDefinition['videoOutputs'] = []
  const savedVideoCount = Object.values(graph).filter((node) => node.class_type === 'SaveVideo'
    || node.class_type === 'VHS_VideoCombine' && node.inputs.save_output !== false).length
  let unclassifiedOutputs = 0
  for (const [nodeId, node] of Object.entries(graph)) {
    if (node.class_type === 'ModelPreviewOverrideKJ') samplingNodes.push(nodeId)
    if (node.class_type !== 'SaveVideo' && node.class_type !== 'VHS_VideoCombine' || node.inputs.save_output === false) continue
    const rawPrefix = node.inputs.filename_prefix
    const prefix = typeof rawPrefix === 'string' ? rawPrefix.replaceAll('\\', '/').split('/').at(-1) : undefined
    const video = linkedNode(graph, node.inputs.video, 0)
    const selectedSegment = prefix && /^(MotionV[23]_[ABC]|H3V3_AB_[AB]_Minimax_H3_Upscale_HD|Ferry35_[ABC]_Selected|H3V3_(Head|Tail|Bridge)_N_Minimax_H3_Selected)$/.test(prefix) &&
      video?.class_type === 'ComfySwitchNode'
    const director = prefix && (directorOutputs.has(prefix) || /^Ferry35_[ABC]_(Draft|Selected|HD)$/.test(prefix) || prefix === 'Ferry35_FULL_ABC') && node.class_type === 'SaveVideo' &&
      (selectedSegment || video?.class_type === (prefix === singleOutputs.selected ? 'ComfySwitchNode' : prefix === 'Ferry35_FULL_ABC' || /^MotionV[23]_FULL$/.test(prefix) || prefix.replace(/__WB_STOP_AFTER_FINAL_V1$/, '').endsWith('_JOIN') ? 'ConcatenateVideo' : 'CreateVideo'))
    const nativeFinal = node.class_type === 'SaveVideo' && savedVideoCount === 1 && isNativeH3VideoOutput(graph, node.inputs)
    const kind = prefix ? kindForPrefix(prefix) ?? (nativeFinal ? 'final' : null) : null
    const supportedFormat = node.class_type === 'SaveVideo'
      ? (nativeFinal || director) && (node.inputs.format === 'auto' || node.inputs.format === 'mp4')
      : node.inputs.format === 'video/h264-mp4'
    if (!prefix || prefix.length > 256 || prefixPattern(prefix) === null || !kind || !supportedFormat) {
      unclassifiedOutputs += 1
      continue
    }
    videoOutputs.push({ nodeId, kind, prefix })
  }
  const final = videoOutputs.find((item) => item.kind === 'final')
  const singlePass = final?.prefix === singleOutputs.first && savedVideoCount === 1
  const doublePass = final?.prefix === singleOutputs.second && savedVideoCount === 1
  const firstPassOnly = final?.prefix === singleOutputs.first || final?.prefix === 'H3V3_Single_Minimax_H3_First' ||
    /^H3V3_(AB|Head|Tail|Bridge)_FULL_Minimax_H3_First_JOIN/.test(final?.prefix ?? '')
  // AB 分段输出不能触发终止，仅认可完整拼接及对应数量的分段。
  const suffix = firstPassOnly ? '_DRAFT' : '_Upscale_HD'
  const partCount = videoOutputs.filter((item) => /^H3V3_AB_[A-Z]_Minimax_H3_/.test(item.prefix) &&
    item.prefix.endsWith(suffix)).length
  const longStop = final?.prefix === (firstPassOnly ? 'H3V3_AB_FULL_Minimax_H3_First_JOIN__WB_STOP_AFTER_FINAL_V1'
    : 'H3V3_AB_FULL_Minimax_H3_Upscale_JOIN__WB_STOP_AFTER_FINAL_V1') &&
    partCount >= 2 && savedVideoCount === 1 + partCount &&
    Array.from({ length: partCount }, (_, index) => String.fromCharCode(65 + index)).every((name) =>
      videoOutputs.some((item) => item.prefix === 'H3V3_AB_' + name + '_Minimax_H3' + suffix))
  const extensionStop = savedVideoCount === 2 && ['Head', 'Tail', 'Bridge'].some((mode) =>
    final?.prefix === 'H3V3_' + mode + '_FULL_Minimax_H3_' + (firstPassOnly ? 'First' : 'Upscale') + '_JOIN__WB_STOP_AFTER_FINAL_V1' &&
    videoOutputs.some((item) => item.prefix === 'H3V3_' + mode + '_N_Minimax_H3' + suffix))
  const marked = final?.prefix.endsWith('__WB_STOP_AFTER_FINAL_V1') && !directorOutputs.has(final.prefix) && savedVideoCount === 1
  return {
    samplingNodes, videoOutputs,
    capabilities: {
      status: 'ready', combat: findCombatSwitches(graph).length === 1, sampling: samplingNodes.length > 0,
      draft: videoOutputs.some((output) => output.kind === 'draft'),
      final: videoOutputs.some((output) => output.kind === 'final'), unclassifiedOutputs,
      ...(partCount >= 2 ? { partCount } : {}),
      ...(firstPassOnly ? { firstPassOnly: true } : {}),
      ...(marked || singlePass || doublePass || longStop || extensionStop ? { stopAfterFinalDownload: true } : {})
    }
  }
}

export function resolveVideoOutput(url: string, definition: WorkflowPreviewDefinition, nodeId?: string | null) {
  if (nodeId) return definition.videoOutputs.find((output) => output.nodeId === nodeId) ?? null
  let filename: string
  try { filename = decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? '') }
  catch { return null }
  // 优先最长前缀，避免 final 前缀包含 draft 前缀时把成片认成低清。
  const matches = definition.videoOutputs.filter((output) => {
    const pattern = prefixPattern(output.prefix)
    if (pattern === null || output.kind === 'draft' && /_Minimax_H3_Upscale(?:_|\.)/.test(filename)) return false
    return new RegExp(`^${pattern}${output.prefix.endsWith('_') ? '' : '(?:_|\\.|$)'}`).test(filename)
  })
    .sort((left, right) => right.prefix.length - left.prefix.length)
  const first = matches[0]
  if (!first || matches.some((output) => output.prefix.length === first.prefix.length && output.kind !== first.kind)) return null
  return first
}

export function classifyWorkflowVideo(url: string, definition: WorkflowPreviewDefinition): VideoKind | null {
  return resolveVideoOutput(url, definition)?.kind ?? null
}
