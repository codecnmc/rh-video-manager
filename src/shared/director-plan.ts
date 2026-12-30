import type { VideoDraft } from './contracts/video'

// 普通镜头保留尾帧时，导出时长由 H3 的 17n + 5 采样格点决定。
export function plannedVideoSeconds({ director, duration }: Pick<VideoDraft, 'director' | 'duration'>) {
  if (director?.mode !== 'single' || director.keepTail === false) return duration
  const frames = Math.ceil((Math.round(duration * 24) - 5) / 17) * 17 + 5
  return Number((frames / 24).toFixed(3))
}

// 自动分段沿用原有阈值。按累计帧取整，余帧不会在段落之间丢失。
export function motionFramePlan(total: number, count = total <= 360 ? 1 : Math.ceil(total / 320)) {
  return Array.from({ length: count }, (_, index) =>
    Math.round(total * (index + 1) / count) - Math.round(total * index / count))
}

export function directorPrompts({ director, prompt }: Pick<VideoDraft, 'director' | 'prompt'>): string[] {
  if (director?.mode === 'long') {
    return [prompt, director.promptB, ...(director.segments ?? []).map(part => part.prompt)]
  }
  if (director?.mode === 'motion' && director.motionFrames) {
    return [prompt, director.promptB || prompt, director.promptC || prompt].slice(0, director.motionFrames.length)
  }
  return [prompt]
}
