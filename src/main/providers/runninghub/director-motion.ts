import { motionFramePlan } from '../../../shared/director-plan'
import { directorResolutions, type VideoDraft } from '../../../shared/contracts/video'
import { prepareReferenceInputs, type Graph, type NativeH3MediaBinding } from './native-h3'
import { singleOutputs } from './workflow-preview'

type Node = Graph[string]
const motionPort = 'ref_videos.ref_video_0'

// V1 单段，V2 共用解码后切片，V3 各段独立读取。按保存出口识别线上图。
export function prepareMotionGraph(graph: Graph, draft: VideoDraft) {
  const director = draft.director
  if (director?.mode !== 'motion') throw new Error('当前镜头不支持动作迁移')
  const high = director.secondPass !== false
  const entries = Object.entries(graph)
  const nodes = Object.values(graph)
  const ids = new Map(entries.map(([id, node]) => [node, id]))
  const saves = nodes.filter(node => node.class_type === 'SaveVideo')
  const split = saves.some(node => String(node.inputs.filename_prefix).endsWith('MotionV3_FULL'))
  const prefixBase = split ? 'MotionV3_' : 'MotionV2_'
  const fixed = saves.some(node => String(node.inputs.filename_prefix).endsWith(prefixBase + 'FULL'))
  const total = Math.round(draft.duration * 24)
  const plan = director.motionFrames ?? motionFramePlan(total)
  const count = plan.length
  if (!fixed && count > 1) throw new Error('请将人物迁移工作流更新为 V5.1 后再提交长动作')
  const invalid = '线上人物迁移连线不匹配，请核对 V5.1 工作流'
  function parent(node: Node, field: string, type: string) {
    const link = node.inputs[field]
    const upstream = Array.isArray(link) ? graph[String(link[0])] : undefined
    if (!upstream || upstream.class_type !== type) throw new Error(invalid)
    return upstream
  }
  function unique(candidates: Node[]) {
    if (candidates.length !== 1) throw new Error(invalid)
    return candidates[0]!
  }
  function save(suffix: string) {
    return unique(saves.filter(node => String(node.inputs.filename_prefix).endsWith(suffix)))
  }
  const loaders = new Set<Node>()
  const final = save(fixed ? prefixBase + 'FULL' : 'Single_Minimax_H3_Selected')
  const roots: Node[] = [final]
  const samplingLabels: Record<string, string> = {}
  const refs: Node[] = []
  const motionLinks: unknown[] = []
  const sizes = directorResolutions[draft.resolution]
  function canvas(node: Node, size: readonly [number, number]) {
    const width = parent(node, 'width', 'ComfySwitchNode')
    parent(width, 'switch', 'PrimitiveBoolean').inputs.value = draft.aspectRatio === '9:16'
    parent(width, 'on_false', 'PrimitiveInt').inputs.value = size[0]
    parent(width, 'on_true', 'PrimitiveInt').inputs.value = size[1]
  }

  // 只分配净动作帧。39 帧上下文由前一段提供，不能计入动作源截取偏移。
  const startFrame = Math.round((director.motionStart ?? 0) * 24)
  let previous: Node | undefined
  let offset = 0
  for (const [index, frames] of plan.entries()) {
    const name = 'ABC'[index]!
    const segment = fixed ? save(prefixBase + name) : final
    const gate = parent(segment, 'video', 'ComfySwitchNode')
    parent(gate, 'switch', 'PrimitiveBoolean').inputs.value = high
    const lowVideo = parent(gate, 'on_false', 'CreateVideo')
    const highVideo = parent(gate, 'on_true', 'CreateVideo')
    const skip = previous ? 39 : 0
    const label = count > 1 ? name + ' 段' : ''
    function pass(video: Node, stage: string) {
      if (video.inputs.fps !== 24) throw new Error(invalid)
      if (video.inputs.codec === 'none') video.inputs.codec = 'auto'
      if (video.inputs.chroma_subsampling === 'none') video.inputs.chroma_subsampling = 'auto'
      const trim = parent(video, 'images', 'ImageFromBatch')
      const audio = parent(video, 'audio', 'TrimAudioDuration')
      if (trim.inputs.batch_index !== skip || audio.inputs.start_index !== skip / 24) throw new Error(invalid)
      trim.inputs.length = frames
      audio.inputs.duration = frames / 24
      const decode = parent(trim, 'image', 'VAEDecode')
      const sampler = parent(decode, 'samples', 'SamplerCustomAdvanced')
      const guider = parent(sampler, 'guider', 'BasicGuider')
      const preview = parent(guider, 'model', 'ModelPreviewOverrideKJ')
      if (stage === '一采' || high) samplingLabels[ids.get(preview)!] = label + stage
      return { decode, ref: parent(guider, 'conditioning', 'MiniMaxH3ReferenceToVideo') }
    }
    const { decode, ref } = pass(lowVideo, '一采')
    if (pass(highVideo, '二采').ref !== ref || refs.includes(ref)) throw new Error(invalid)
    canvas(ref, sizes.draft)
    canvas(unique(nodes.filter(node => node.class_type === 'ImageScale' &&
      Array.isArray(node.inputs.image) && node.inputs.image[0] === ids.get(decode))), sizes.final)
    // 续段的音频与遮罩也依赖同一个总帧数节点，保留这条公共上游。
    if (skip) {
      const length = parent(ref, 'length', 'ComfyMathExpression')
      length.inputs.expression = 'ceil((round(a * 24) + 34) / 17) * 17 + 5'
      parent(length, 'values.a', 'PrimitiveFloat').inputs.value = frames / 24
    } else {
      ref.inputs.length = Math.ceil((frames - 5) / 17) * 17 + 5
    }
    // 姿态版与原帧版共用一个分段加载器，必须校验两条路径指向同一份动作源。
    const link = ref.inputs[motionPort]
    const sourceNode = Array.isArray(link) ? graph[String(link[0])] : undefined
    let loader: Node
    const poseVersion = sourceNode?.class_type === 'ComfySwitchNode'
    if (poseVersion) {
      loader = parent(sourceNode, 'on_false', 'VHS_LoadVideo')
      const pose = parent(sourceNode, 'on_true', 'DWPreprocessor')
      if (parent(pose, 'image', 'VHS_LoadVideo') !== loader) throw new Error(invalid)
      const enabled = director.poseEnabled ?? parent(sourceNode, 'switch', 'PrimitiveBoolean').inputs.value
      if (typeof enabled !== 'boolean') throw new Error(invalid)
      ref.inputs[motionPort] = enabled ? sourceNode.inputs.on_true : sourceNode.inputs.on_false
    } else {
      if (director.poseEnabled) throw new Error('线上人物迁移工作流缺少姿态开关，请检查 V5.1 模板')
      loader = parent(ref, motionPort, fixed && !split ? 'ImageFromBatch' : 'VHS_LoadVideo')
    }
    if (loaders.has(loader)) throw new Error(invalid)
    if (loader.class_type === 'ImageFromBatch') {
      // 兼容旧图：在任务副本中复用切片位置，从源文件直接跳帧，避免整批解码不足时后段只拿到末帧。
      const source = parent(loader, 'image', 'VHS_LoadVideo')
      loader.class_type = source.class_type
      loader.inputs = structuredClone(source.inputs)
    }
    loaders.add(loader)
    // 姿态版的续段首 39 帧对应上段结尾，动作参考也向前取相同的帧数。
    const overlap = poseVersion ? skip : 0
    Object.assign(loader.inputs, { force_rate: 24, select_every_nth: 1,
      skip_first_frames: startFrame + offset - overlap, frame_load_cap: frames + overlap })
    if (director.motionWidth !== undefined) {
      loader.inputs.custom_width = director.motionWidth
      loader.inputs.custom_height = 0
    }
    offset += frames
    // 先断开模板文本选择器，裁剪图时移除未使用的示例提示词。
    ref.inputs.prompt = ''
    refs.push(ref)
    motionLinks.push(ref.inputs[motionPort])
    const selected = high ? gate.inputs.on_true : gate.inputs.on_false
    segment.inputs.video = selected
    if (previous) {
      const join = unique(nodes.filter(node => node.class_type === 'ConcatenateVideo' &&
        Array.isArray(node.inputs['videos.video1']) && node.inputs['videos.video1'][0] === ids.get(gate)))
      const left = parent(join, 'videos.video0', 'CreateVideo')
      const scale = parent(left, 'images', 'ImageScale')
      const components = parent(scale, 'image', 'GetVideoComponents')
      if (parent(components, 'video', previous.class_type) !== previous) throw new Error(invalid)
      join.inputs['videos.video1'] = selected
      previous = join
    } else {
      // 下一段以 A 段选定画质为边界，绕过未选中的采样分支。
      for (const node of nodes) {
        if (node.class_type === 'GetVideoComponents' && Array.isArray(node.inputs.video) &&
          node.inputs.video[0] === ids.get(gate)) node.inputs.video = selected
      }
      previous = high ? highVideo : lowVideo
    }
    if (count > 1) {
      const role = 'AB_' + name
      segment.inputs.filename_prefix = 'video/H3V3_' + role + '_Minimax_H3_' + (high ? 'Upscale_HD' : 'DRAFT')
      roots.push(segment)
    }
  }
  if (!previous) throw new Error(invalid)
  final.inputs.video = [ids.get(previous)!, 0]
  const joined = 'H3V3_AB_FULL_Minimax_H3_' + (high ? 'Upscale' : 'First') + '_JOIN'
  const prefix = count > 1 ? joined : (high ? singleOutputs.second : singleOutputs.first).replace('__WB_STOP_AFTER_FINAL_V1', '')
  final.inputs.filename_prefix = 'video/' + prefix + (director.autoStop ? '__WB_STOP_AFTER_FINAL_V1' : '')
  if (director.autoStop) {
    const end = unique(nodes.filter(node => node.class_type === 'PreviewAny' &&
      Array.isArray(node.inputs.source) && graph[String(node.inputs.source[0])]?.class_type === 'ComfySwitchNode'))
    const gate = parent(end, 'source', 'ComfySwitchNode')
    const sleep = parent(gate, 'on_true', 'Sleep')
    if (parent(sleep, 'input', 'SaveVideo') !== final) throw new Error(invalid)
    Object.assign(sleep.inputs, { minutes: 5, seconds: 0 })
    end.inputs.source = gate.inputs.on_true
    roots.push(end)
  }
  // 图片与声音走通用绑定，保留动作源的分段取帧连接，避免通用上传器重置取帧范围。
  for (const ref of refs) delete ref.inputs[motionPort]
  const bind = prepareReferenceInputs(graph, refs[0]!, { continuation: refs[1], additional: refs.slice(2) })
  refs.forEach((ref, index) => { ref.inputs[motionPort] = motionLinks[index] })
  const applyNativeMedia: NativeH3MediaBinding = (media, prompt, promptB, additional) => {
    const videos = media.filter(item => item.reference.kind === 'video')
    if (videos.length !== 1) throw new Error('人物迁移需要一个动作源视频')
    for (const loader of loaders) loader.inputs.video = videos[0]!.filename
    const prompts = [prompt, promptB ?? prompt, additional?.[0] ?? prompt]
    bind(media.filter(item => item.reference.kind !== 'video'), prompt, prompts[1])
    refs.forEach((ref, index) => {
      ref.inputs[motionPort] = motionLinks[index]
      ref.inputs.prompt = prompts[index]!
    })
  }
  return { roots, nodeId: ids.get(refs[0]!)!, samplingLabels, applyNativeMedia }
}
