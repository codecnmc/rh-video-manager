import type { Graph } from './native-h3'

type Node = Graph[string]
type Segment = { low: Node; high: Node; ref: Node; duration: Node; audio: Node }

// 只复制 B 的续接子图。A 的上游资源保持共享，尾部依赖改接刚刚生成的最近一段。
export function appendLongSegments(graph: Graph, first: Segment, second: Segment, full: Node,
  parts: { prompt: string; frames: number }[], labels: Record<string, string>, high: boolean) {
  const ids = new Map(Object.entries(graph).map(([id, node]) => [node, id] as const))
  const required = (node: Node) => {
    const id = ids.get(node)
    if (!id) throw new Error('缺少长镜头续接节点')
    return id
  }
  const link = (value: unknown): value is [string, number] => Array.isArray(value) &&
    typeof value[0] === 'string' && typeof value[1] === 'number' && Boolean(graph[value[0]])
  const upstream = (value: unknown) => {
    if (!link(value)) throw new Error('长镜头缺少音视频合并连接')
    return graph[value[0]]!
  }
  const shared = new Set<string>()
  function collect(id: string) {
    if (shared.has(id)) return
    shared.add(id)
    for (const value of Object.values(graph[id]!.inputs)) if (link(value)) collect(value[0])
  }
  collect(required(first.low))
  if (high) collect(required(first.high))
  const saves = Object.values(graph).filter((n) => n.class_type === 'SaveVideo' &&
    String(n.inputs.filename_prefix).endsWith(high ? 'H3V3_AB_B_Minimax_H3_Upscale_HD' : 'H3V3_AB_B_Minimax_H3_DRAFT'))
  if (saves.length !== 1) throw new Error('长镜头 B 段保存出口不完整')
  const join = upstream(full.inputs.video)
  const audio = upstream(join.inputs.complete_audio)
  const extra: Node[] = []
  let previousLow = required(second.low)
  let previousHigh = high ? required(second.high) : ''
  let next = 1
  function add(original: Node) {
    while (graph[String(next)]) next++
    const id = String(next++)
    graph[id] = structuredClone(original)
    return id
  }
  for (const [index, part] of parts.entries()) {
    const name = String.fromCharCode(67 + index)
    const copies = new Map([[required(first.low), previousLow]])
    if (high) copies.set(required(first.high), previousHigh)
    function copy(id: string): string {
      const existing = copies.get(id)
      if (existing) return existing
      if (shared.has(id)) return id
      const child = add(graph[id]!)
      copies.set(id, child)
      const node = graph[child]!
      for (const value of Object.values(node.inputs)) if (link(value)) value[0] = copy(value[0])
      if (labels[id]) labels[child] = labels[id]!.replace(/^B 段/, name + ' 段')
      return child
    }
    for (const save of saves) {
      const node = graph[copy(required(save))]!
      node.inputs.filename_prefix = String(save.inputs.filename_prefix).replace('H3V3_AB_B_', 'H3V3_AB_' + name + '_')
    }
    const ref = graph[copy(required(second.ref))]!
    ref.inputs.prompt = part.prompt
    extra.push(ref)
    graph[copy(required(second.duration))]!.inputs.value = part.frames / 24
    previousLow = copy(required(second.low))
    if (high) previousHigh = copy(required(second.high))

    // 沿用模板的双输入合并节点，完整音轨和视频以同样顺序追加，不重复拼入上下文。
    const mixId = add(audio)
    const joinedId = add(join)
    const mix = graph[mixId]!
    const joined = graph[joinedId]!
    mix.inputs.audio1 = upstream(full.inputs.video).inputs.complete_audio
    mix.inputs.audio2 = [copy(required(second.audio)), 0]
    joined.inputs['videos.video0'] = full.inputs.video
    joined.inputs['videos.video1'] = [copy(required(upstream(join.inputs['videos.video1']))), 0]
    joined.inputs.complete_audio = [mixId, 0]
    full.inputs.video = [joinedId, 0]
  }
  return extra
}
