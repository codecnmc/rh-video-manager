import { directorResolutions, directorWorkflows, type VideoDraft } from '../../../shared/contracts/video'
import { prepareReferenceInputs, type Graph, type NativeH3MediaBinding } from './native-h3'
import { prepareMotionGraph } from './director-motion'
import { appendLongSegments } from './director-long'
import { outputLabel, singleOutputs } from './workflow-preview'

type Node = Graph[string]

// 仅保留所选成片及等待出口的上游，避免关闭二采后仍执行高清分支或重复保存一采。
function retainOutputs(graph: Graph, outputs: Node[]) {
  const keep = new Set<Node>()
  function visit(node: Node) {
    if (keep.has(node)) return
    keep.add(node)
    for (const input of Object.values(node.inputs)) {
      if (!Array.isArray(input) || typeof input[0] !== 'string') continue
      const parent = graph[input[0]]
      if (parent) visit(parent)
    }
  }
  for (const output of outputs) visit(output)
  for (const [id, node] of Object.entries(graph)) if (!keep.has(node)) delete graph[id]
}

// 采样和续接仍使用模型对齐尺寸。所有段在封装前统一画幅，避免拼接时尺寸不同。
function sizeDirectorOutputs(graph: Graph, draft: VideoDraft) {
  const [longEdge, shortEdge] = directorResolutions[draft.resolution].output
  const portrait = draft.aspectRatio === '9:16'
  const width = portrait ? shortEdge : longEdge
  const height = portrait ? longEdge : shortEdge
  let nextId = 1
  for (const video of Object.values(graph)) {
    if (video.class_type !== 'CreateVideo') continue
    const image = video.inputs.images
    if (!Array.isArray(image) || !graph[String(image[0])]) throw new Error('线上导演台成片缺少画面连接')
    while (graph[String(nextId)]) nextId++
    const id = String(nextId++)
    graph[id] = {
      class_type: 'ImageScale',
      inputs: { image, width, height, upscale_method: 'bicubic', crop: 'center' }
    }
    video.inputs.images = [id, 0]
  }
}

export function prepareDirectorGraph(graph: Graph, draft: VideoDraft, workflowId?: string) {
  const director = draft.director
  if (!director || workflowId !== directorWorkflows[director.mode].workflowId) throw new Error('线上导演台镜头模式与工作流 ID 不一致')
  if (director.mode === 'motionTail') throw new Error('动作尾接已下线，请新建人物迁移镜头')
  if (director.mode === 'motion') {
    const { roots, ...binding } = prepareMotionGraph(graph, draft)
    retainOutputs(graph, roots)
    sizeDirectorOutputs(graph, draft)
    return binding
  }
  const long = director.mode === 'long'
  const external = directorWorkflows[director.mode].videos
  const extension = { single: '', long: '', head: 'Head', tail: 'Tail', bridge: 'Bridge' }[director.mode]
  const aligned = long || external > 0
  const nodes = Object.values(graph)
  const saves = nodes.filter((node) => node.class_type === 'SaveVideo')
  const refs = Object.entries(graph).filter(([, node]) => node.class_type === 'MiniMaxH3ReferenceToVideo')
  const samplingLabels: Record<string, string> = {}
  const newSegment = external > 0 && saves.find((node) =>
    String(node.inputs.filename_prefix).endsWith('H3V3_' + extension + '_N_Minimax_H3_Selected'))
  if (refs.length !== (long ? 2 : 1) || saves.length !== (long ? 5 : external && !newSegment ? 3 : 2)) throw new Error('线上导演台全能参考或保存节点数量不匹配')

  function source(node: Node, field: string, type: string, slot?: number): Node {
    const link = node.inputs[field]
    const parent = Array.isArray(link) && typeof link[0] === 'string' && (slot === undefined || link[1] === slot)
      ? graph[link[0]] : undefined
    if (!parent || parent.class_type !== type) throw new Error(`线上导演台缺少 ${type} → ${node.class_type}.${field} 连接`)
    return parent
  }

  const selected = director.mode === 'single' && saves.find((node) =>
    String(node.inputs.filename_prefix).split(/[\\/]/).at(-1) === singleOutputs.selected)
  let selector: Node | undefined
  const fullSave = long && saves.find((node) =>
    String(node.inputs.filename_prefix).endsWith('H3V3_AB_FULL_Minimax_H3_Upscale_JOIN'))
  const extensionSave = newSegment && saves.find((node) =>
    String(node.inputs.filename_prefix).endsWith('H3V3_' + extension + '_FULL_Minimax_H3_Upscale_JOIN'))
  const target = selected || fullSave || extensionSave
  const secondPass = director.secondPass !== false
  const autoStop = director.autoStop === true
  let waitEnd: Node | undefined
  if (selected) {
    selector = source(selected, 'video', 'ComfySwitchNode', 0)
    source(selector, 'switch', 'PrimitiveBoolean', 0)
  }
  if (target) {
    const sleep = nodes.find((node) => node.class_type === 'Sleep' && Array.isArray(node.inputs.input) &&
      graph[node.inputs.input[0]] === target)
    if (sleep && source(sleep, 'input', 'SaveVideo', 0) === target) {
      const gate = nodes.find((node) => node.class_type === 'ComfySwitchNode' &&
        Array.isArray(node.inputs.on_true) && graph[node.inputs.on_true[0]] === sleep)
      if (gate) {
        source(gate, 'switch', 'PrimitiveBoolean', 0)
        if (source(gate, 'on_false', 'SaveVideo', 0) !== target) throw new Error('自动终止旁路未连接完整成片')
      }
      waitEnd = nodes.find((node) => node.class_type === 'PreviewAny' && Array.isArray(node.inputs.source) &&
        graph[node.inputs.source[0]] === (gate ?? sleep))
      // 工作台以草稿为准，覆盖画布分钟开关。关闭时 retainOutputs 会移除整个等待支路。
      sleep.inputs.minutes = autoStop ? 5 : 0
      sleep.inputs.seconds = 0
      if (waitEnd && gate) waitEnd.inputs.source = gate.inputs.on_true
    }
  }
  if ((!target || !waitEnd) && (autoStop || !secondPass || selected || newSegment)) {
    throw new Error('请先将对应的镜头工作流更新为双开关版，检查成片等待连接')
  }

  // 长镜头校验也会调用 output，须先初始化它读取的续写开关。
  const segmentGate = newSegment ? source(newSegment, 'video', 'ComfySwitchNode', 0) : undefined

  // 校验两段共用同一个开关，先恢复二采直连供下方核验，再按草稿选择合片来源。
  if (long && fullSave && waitEnd) {
    const join = source(fullSave, 'video', 'ConcatenateVideo', 0)
    let shared: Node | undefined
    for (const [index, name] of ['A', 'B'].entries()) {
      const port = 'videos.video' + index
      const gate = source(join, port, 'ComfySwitchNode', 0)
      const control = source(gate, 'switch', 'PrimitiveBoolean', 0)
      const hd = saves.find((node) => String(node.inputs.filename_prefix).endsWith('H3V3_AB_' + name + '_Minimax_H3_Upscale_HD'))
      if (!hd || source(hd, 'video', 'ComfySwitchNode', 0) !== gate || (shared && shared !== control) ||
        source(gate, 'on_false', 'CreateVideo', 0) !== output('H3V3_AB_' + name + '_Minimax_H3_DRAFT', 'CreateVideo')) {
        throw new Error('长镜头分段画质开关与合片连接不一致')
      }
      shared = control
      hd.inputs.video = join.inputs[port] = gate.inputs.on_true
    }
  }

  function output(prefix: string, type: string) {
    if (segmentGate && prefix.startsWith('H3V3_' + extension + '_N_')) {
      return source(segmentGate, prefix.endsWith('_DRAFT') ? 'on_false' : 'on_true', type, 0)
    }
    if (selector && prefix === 'H3V3_Single_Minimax_H3_Upscale_HD') return source(selector, 'on_true', type, 0)
    const matches = saves.filter((save) => String(save.inputs.filename_prefix).replaceAll('\\', '/').split('/').at(-1) === prefix)
    if (matches.length !== 1) throw new Error(`线上导演台缺少唯一的 ${prefix} 输出`)
    return source(matches[0]!, 'video', type)
  }

  const highCanvases = new Set<Node>()
  function pass(prefix: string, skip: number, high: boolean) {
    const video = output(prefix, 'CreateVideo')
    if (video.inputs.fps !== 24) throw new Error('线上导演台须为 24 fps')
    if (video.inputs.chroma_subsampling === 'none') video.inputs.chroma_subsampling = 'auto'
    if (video.inputs.codec === 'none') video.inputs.codec = 'auto'
    const trim = source(video, 'images', 'ImageFromBatch')
    const audio = source(video, 'audio', 'TrimAudioDuration')
    if (trim.inputs.batch_index !== skip || audio.inputs.start_index !== skip / 24) {
      throw new Error('线上导演台音画去重起点不匹配')
    }
    const decode = source(trim, 'image', 'VAEDecode', 0)
    const sampler = source(decode, 'samples', 'SamplerCustomAdvanced', 0)
    const guider = source(sampler, 'guider', 'BasicGuider')
    // 按保存出口反查预览节点，步数归零时仍能区分 A/B 和一采、二采。
    const preview = source(guider, 'model', 'ModelPreviewOverrideKJ')
    const previewId = Object.keys(graph).find((id) => graph[id] === preview)!
    const label = outputLabel(prefix)?.replace(/低清$|成片$/, '')
    if (label) samplingLabels[previewId] = label
    const sigmas = sampler.inputs.sigmas
    const legacy = high && Array.isArray(sigmas) && graph[String(sigmas[0])]?.class_type === 'SplitSigmas'
    const schedule = source(sampler, 'sigmas', legacy ? 'SplitSigmas' : 'BasicScheduler', legacy ? 1 : 0)
    const ref = source(guider, 'conditioning', 'MiniMaxH3ReferenceToVideo')
    return { video, ref, trim, audio, sampler, schedule, decode, legacy }
  }

  function checkRefinement(low: ReturnType<typeof pass>, high: ReturnType<typeof pass>, skip: number) {
    const steps = low.schedule.inputs.steps
    const split = high.schedule.inputs.step
    if (high.legacy && (source(high.schedule, 'sigmas', 'BasicScheduler', 0) !== low.schedule ||
      typeof steps !== 'number' || typeof split !== 'number' || !Number.isInteger(steps) || !Number.isInteger(split) ||
      split < 0 || split >= steps)) throw new Error('线上导演台二采未连接一采的有效末段调度，请检查采样步数和切分位置')

    // 从二采回溯实际参与生成的画面，跳过续接时加在左右两侧的原片边界。
    const av = source(high.sampler, 'latent_image', 'LTXVConcatAVLatent', 0)
    const videoType = high.legacy ? 'LTXVSeparateAVLatent' : 'VAEEncode'
    let video: Node
    if (external || skip) {
      const mask = source(av, 'video_latent', 'SetLatentNoiseMask', 0)
      let concat = source(mask, 'samples', 'LatentConcat', 0)
      if (external === 2) concat = source(concat, 'samples1', 'LatentConcat', 0)
      const cut = source(concat, skip ? 'samples2' : 'samples1', 'LatentCut', 0)
      video = source(cut, 'samples', videoType, 0)
    } else {
      video = source(av, 'video_latent', videoType, 0)
    }
    // 校验模板后直连整段一采画面，保留续接所需的上下文帧和边界遮罩。
    if (!high.legacy) {
      const scale = source(video, 'pixels', 'ImageScale', 0)
      const { steps: refineSteps, denoise } = high.schedule.inputs
      if (high.schedule === low.schedule || typeof refineSteps !== 'number' || !Number.isInteger(refineSteps) ||
        refineSteps < 1 || typeof denoise !== 'number' || denoise <= 0 || denoise >= 1) {
        throw new Error('线上导演台二采需要独立的精修步数和降噪强度')
      }
      if (source(scale, 'image', 'VAEDecode', 0) !== low.decode ||
        source(video, 'vae', 'VAELoader', 0) !== source(low.decode, 'vae', 'VAELoader', 0)) {
        throw new Error('线上导演台二采须使用本段一采的完整解码画面和相同视频 VAE')
      }
      video.inputs.pixels = scale.inputs.image
      highCanvases.add(scale)
      return
    }
    const upscale = source(video, 'av_latent', 'MiniMaxH3LatentUpscaleWithModel', 0)
    highCanvases.add(upscale)
    if (source(upscale, 'samples', 'SamplerCustomAdvanced', 0) !== low.sampler) {
      throw new Error('线上导演台二采放大节点未使用本段一采结果')
    }
    // 旧模板直接拆分一采音画潜变量，跳过放大模型。
    video.inputs.av_latent = upscale.inputs.samples
  }

  function segment(name: string, seconds: number, skip: number, prompt: string) {
    const low = pass(`H3V3_${name}_Minimax_H3_DRAFT`, skip, false)
    const high = pass(`H3V3_${name}_Minimax_H3_Upscale_HD`, skip, true)
    checkRefinement(low, high, skip)
    const { ref } = low
    if (ref !== high.ref || low.audio !== high.audio) throw new Error('线上导演台两采提示或音轨未共享')
    // 保留帧数节点的下游连接，裁切、音频与续接遮罩必须同时随时长更新。
    const length = source(ref, 'length', 'ComfyMathExpression')
    const frames = source(low.trim, 'length', 'ComfyMathExpression')
    const time = source(low.audio, 'duration', 'ComfyMathExpression')
    if (source(high.trim, 'length', 'ComfyMathExpression') !== frames ||
      source(time, 'values.a', 'ComfyMathExpression') !== frames ||
      source(aligned ? frames : length, 'values.a', 'ComfyMathExpression') !== (aligned ? length : frames)) {
      throw new Error('线上导演台画面与音频时长连接不一致')
    }
    const duration = source(aligned ? length : frames, 'values.a', 'PrimitiveFloat')
    duration.inputs.value = seconds
    // 15 秒采样 362 帧后保留 360 帧。长镜头 294 + 345 - 39 = 600 帧。
    const overlap = external ? 39 * external : skip
    if (external) {
      // 原片位于左侧时从帧首裁剪，位于右侧时通过保留帧数裁掉帧尾。
      length.inputs.expression = `min(362, max(124, round((a * 24 + ${overlap} - 5) / 17) * 17 + 5))`
    } else {
      length.inputs.expression = long ? `round(a * 24) + ${skip}` : 'ceil((a - 5) / 17) * 17 + 5'
    }
    frames.inputs.expression = aligned ? `a - ${overlap}` : 'round(a * 24)'
    time.inputs.expression = 'a / 24'
    if (director?.mode === 'single' && director.keepTail !== false) {
      // 画面和音轨共用采样总帧数，保留对齐尾帧。采样长度仍由目标帧数推导，避免回环。
      low.trim.inputs.length = ref.inputs.length
      high.trim.inputs.length = ref.inputs.length
      time.inputs['values.a'] = ref.inputs.length
    }
    ref.inputs.prompt = prompt
    return { ref, duration, video: high.video, audio: high.audio, low: low.sampler, high: high.sampler }
  }

  const start = director.mode === 'tail' || director.mode === 'bridge' ? 39 : 0
  const first = segment(extension ? `${extension}_N` : long ? 'AB_A' : 'Single', director.mode === 'long' ? (director.framesA ?? 294) / 24 : draft.duration, start, draft.prompt)
  const sizes = directorResolutions[draft.resolution]
  const orientation = source(source(first.ref, 'width', 'ComfySwitchNode'), 'switch', 'PrimitiveBoolean')
  const dimensions = new Map<Node, number>()

  // 从实际宽高连线找到长短边。A/B、接缝和原片共用尺寸节点时必须写入相同的值。
  function setCanvas(canvas: Node, [longEdge, shortEdge]: readonly [number, number]) {
    for (const field of ['width', 'height']) {
      const axis = source(canvas, field, 'ComfySwitchNode')
      if (source(axis, 'switch', 'PrimitiveBoolean') !== orientation) throw new Error('线上导演台双采画幅开关不一致')
      for (const branch of ['on_false', 'on_true']) {
        const isLong = (field === 'width') === (branch === 'on_false')
        const pixels = isLong ? longEdge : shortEdge
        const size = source(axis, branch, 'PrimitiveInt')
        if (dimensions.has(size) && dimensions.get(size) !== pixels) throw new Error('线上导演台的长短边或双采尺寸连接冲突')
        dimensions.set(size, pixels)
      }
    }
  }

  for (const [, ref] of refs) setCanvas(ref, sizes.draft)
  const originals: Node[] = []
  let continuation: Node | undefined
  let secondSegment: ReturnType<typeof segment> | undefined
  if (director.mode === 'long') {
    const second = segment('AB_B', (director.framesB ?? 306) / 24, 39, director.promptB)
    secondSegment = second
    continuation = second.ref
    const full = output('H3V3_AB_FULL_Minimax_H3_Upscale_JOIN', 'ConcatenateVideo')
    const audio = source(full, 'complete_audio', 'AudioConcat')
    if (first.duration === second.duration || first.ref === second.ref || source(full, 'videos.video0', 'CreateVideo') !== first.video ||
      source(full, 'videos.video1', 'CreateVideo') !== second.video || source(audio, 'audio1', 'TrimAudioDuration') !== first.audio ||
      source(audio, 'audio2', 'TrimAudioDuration') !== second.audio) throw new Error('线上导演台 A、B 段合并顺序不匹配')

    // 验证 B 两采均从 A 对应采样取尾部，音频从 A 一采取尾部。
    function checkTail(sampler: Node, field: string, from: Node, amount: number) {
      const latent = source(sampler, 'latent_image', 'LTXVConcatAVLatent')
      const masked = source(latent, field, 'SetLatentNoiseMask')
      const concat = source(masked, 'samples', 'LatentConcat')
      const tail = source(concat, 'samples1', 'LatentCut')
      const split = source(tail, 'samples', 'LTXVSeparateAVLatent')
      if (source(split, 'av_latent', 'SamplerCustomAdvanced') !== from || tail.inputs.amount !== amount || tail.inputs.index !== -amount) {
        throw new Error('线上导演台续接参考与冻结长度不匹配')
      }
    }
    checkTail(second.low, 'video_latent', first.low, 12)
    checkTail(second.low, 'audio_latent', first.low, 65)
    checkTail(second.high, 'video_latent', first.high, 12)
  }
  if (external) {
    const full = output(`H3V3_${extension}_FULL_Minimax_H3_Upscale_JOIN`, 'ConcatenateVideo')
    const newPort = start ? 'videos.video1' : 'videos.video0'
    if (segmentGate) {
      if (source(full, newPort, 'ComfySwitchNode', 0) !== segmentGate) throw new Error('续写分段与合片画质开关不一致')
      // 先以高清连接核验双采边界，再按草稿切换最终合片输入。
      full.inputs[newPort] = segmentGate.inputs.on_true
    }
    const parts = Array.from({ length: external + 1 }, (_, index) => source(full, `videos.video${index}`, 'CreateVideo'))
    const insertAt = start ? 1 : 0
    if (parts[insertAt] !== first.video) throw new Error('线上导演台新增段在合片中的位置不匹配')
    const mix = source(full, 'complete_audio', 'AudioConcat')
    const pair = external === 2 ? source(mix, 'audio1', 'AudioConcat') : mix
    const audio = [source(pair, 'audio1', 'TrimAudioDuration'), source(pair, 'audio2', 'TrimAudioDuration')]
    if (external === 2) audio.push(source(mix, 'audio2', 'TrimAudioDuration'))
    for (const [index, part] of parts.entries()) {
      if (part.inputs.fps !== 24 || source(part, 'audio', 'TrimAudioDuration') !== audio[index]) throw new Error('线上导演台拼接音轨顺序或帧率不匹配')
      if (index === insertAt) continue
      const originalScale = source(part, 'images', 'ImageScale')
      if (segmentGate) {
        const control = source(segmentGate, 'switch', 'PrimitiveBoolean', 0)
        for (const field of ['width', 'height']) {
          const axis = source(originalScale, field, 'ComfySwitchNode', 0)
          if (source(axis, 'switch', 'PrimitiveBoolean', 0) !== control) throw new Error('续写原片与新增段的画幅开关不一致')
          originalScale.inputs[field] = secondPass ? axis.inputs.on_true : axis.inputs.on_false
        }
      }
      setCanvas(originalScale, secondPass ? sizes.final : sizes.draft)
      const components = source(originalScale, 'image', 'GetVideoComponents')
      const loader = source(components, 'video', 'LoadVideo')
      if (originals.includes(loader)) throw new Error('线上导演台左右原片共用了加载器')
      originals.push(loader)
      // 左边取末尾、右边取开头，确认两采实际取自对应的合片输入。
      const before = index < insertAt
      for (const sampler of [first.low, first.high]) {
        const av = source(sampler, 'latent_image', 'LTXVConcatAVLatent')
        const masked = source(av, 'video_latent', 'SetLatentNoiseMask')
        const outer = source(masked, 'samples', 'LatentConcat')
        const edge = external === 2 && before ? source(outer, 'samples1', 'LatentConcat') : outer
        const encoded = source(edge, before ? 'samples1' : 'samples2', 'VAEEncode')
        const edgeScale = source(encoded, 'pixels', 'ImageScale')
        setCanvas(edgeScale, sampler === first.low ? sizes.draft : sizes.final)
        const cut = source(edgeScale, 'image', 'ImageFromBatch')
        if (source(cut, 'image', 'GetVideoComponents') !== components ||
          cut.inputs.length !== 39 || cut.inputs.batch_index !== (before ? -39 : 0)) throw new Error('线上导演台原片边界连接不匹配')
      }
    }
  }
  if (highCanvases.size !== refs.length) throw new Error('线上导演台缺少对应的二采放大节点')
  for (const canvas of highCanvases) setCanvas(canvas, sizes.final)
  for (const [node, pixels] of dimensions) node.inputs.value = pixels
  orientation.inputs.value = draft.aspectRatio === '9:16'
  if (target && waitEnd) {
    if (selected && selector) {
      if (source(selector, 'on_false', 'CreateVideo', 0) !== output('H3V3_Single_Minimax_H3_DRAFT', 'CreateVideo')) {
        throw new Error('线上普通镜头开关的一采输入与预览不一致')
      }
      selected.inputs.video = secondPass ? selector.inputs.on_true : selector.inputs.on_false
      const prefix = secondPass ? singleOutputs.second : singleOutputs.first
      selected.inputs.filename_prefix = String(selected.inputs.filename_prefix).replace(singleOutputs.selected,
        autoStop ? prefix : prefix.replace('__WB_STOP_AFTER_FINAL_V1', ''))
    } else if (extensionSave && newSegment && segmentGate) {
      const join = source(extensionSave, 'video', 'ConcatenateVideo', 0)
      newSegment.inputs.video = secondPass ? segmentGate.inputs.on_true : segmentGate.inputs.on_false
      join.inputs[start ? 'videos.video1' : 'videos.video0'] = newSegment.inputs.video
      newSegment.inputs.filename_prefix = String(newSegment.inputs.filename_prefix).replace(/_Selected$/, secondPass ? '_Upscale_HD' : '_DRAFT')
      const prefix = String(extensionSave.inputs.filename_prefix)
      extensionSave.inputs.filename_prefix = (secondPass ? prefix : prefix.replace('_Upscale_JOIN', '_First_JOIN')) +
        (autoStop ? '__WB_STOP_AFTER_FINAL_V1' : '')
    } else if (fullSave) {
      const join = source(fullSave, 'video', 'ConcatenateVideo', 0)
      if (!secondPass) {
        for (const [index, name] of ['A', 'B'].entries()) {
          const draftSave = saves.find((node) => String(node.inputs.filename_prefix).endsWith('H3V3_AB_' + name + '_Minimax_H3_DRAFT'))!
          join.inputs['videos.video' + index] = draftSave.inputs.video
        }
      }
      const prefix = String(fullSave.inputs.filename_prefix)
      fullSave.inputs.filename_prefix = (secondPass ? prefix : prefix.replace('_Upscale_JOIN', '_First_JOIN')) +
        (autoStop ? '__WB_STOP_AFTER_FINAL_V1' : '')
    }
    const roots = saves.filter((node) => {
      if (node === target || node === newSegment) return true
      return long && String(node.inputs.filename_prefix).endsWith(secondPass ? '_Upscale_HD' : '_DRAFT')
    })
    if (autoStop) roots.push(waitEnd)
    retainOutputs(graph, roots)
    for (const id of Object.keys(samplingLabels)) if (!graph[id]) delete samplingLabels[id]
  }
  const nodeId = refs.find(([, ref]) => ref === first.ref)![0]
  const additional = director.mode === 'long' && secondSegment && fullSave && director.segments?.length
    ? appendLongSegments(graph, first, secondSegment, fullSave, director.segments, samplingLabels, secondPass) : []
  sizeDirectorOutputs(graph, draft)
  const bind = prepareReferenceInputs(graph, first.ref, { continuation, additional })
  const applyNativeMedia: NativeH3MediaBinding = (media, prompt, promptB, extraPrompts) => {
    // 网关按引用编号升序传入。原片单独接入 LoadVideo，图片、音频沿用各自的编号。
    const videos = media.filter((item) => item.reference.kind === 'video')
    if (director.mode === 'bridge' && director.reverse) videos.reverse()
    if (videos.length !== originals.length) throw new Error('当前原片数量与续写模式不一致')
    originals.forEach((node, index) => { node.inputs.file = videos[index]!.filename })
    if (additional.length !== (extraPrompts?.length ?? 0)) throw new Error('追加段提示词与工作流不一致')
    additional.forEach((ref, index) => { ref.inputs.prompt = extraPrompts?.[index] })
    bind(media.filter((item) => item.reference.kind !== 'video'), prompt, promptB)
  }
  return { nodeId, applyNativeMedia, samplingLabels }
}
