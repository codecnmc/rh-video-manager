import { z } from 'zod'
import type { PreviewMedia } from '../../../shared/contracts/preview'
import { outputLabel } from './workflow-preview'
import type { WorkflowPreviewDefinition } from './workflow-preview'

const kjSchema = z.object({
  node_id: z.union([z.string(), z.number()]).transform(String),
  step: z.number().int().min(0).max(100000),
  total: z.number().int().min(0).max(100000),
  image: z.string().max(24 * 1024 * 1024).optional(),
  mime: z.enum(['image/jpeg', 'image/webp', 'video/mp4']).optional()
})

export function allowedMediaUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443') && (
      url.hostname === 'rh-images.xiaoyaoyou.com' ||
      url.hostname === 'rh-images-tos.xiaoyaoyou.com' ||
      url.hostname === 'rh-comfyui01.tos-cn-beijing.volces.com' ||
      url.hostname === 'rh-images-1252422369.cos.ap-beijing.myqcloud.com'
    )
  } catch { return false }
}

type Sampling = { step: number; total: number; media: PreviewMedia | null }

export function inspectSampling(value: unknown, definition: WorkflowPreviewDefinition): {
  sampling: Sampling | null; reason: 'accepted' | 'schema' | 'node-mismatch' | 'invalid-image' | 'missing-image'
} {
  const parsed = kjSchema.safeParse(value)
  if (!parsed.success) return { sampling: null, reason: 'schema' }
  if (!definition.samplingNodes.includes(parsed.data.node_id)) return { sampling: null, reason: 'node-mismatch' }
  const { step, total, image, mime = 'image/jpeg' } = parsed.data
  if (step > total) return { sampling: null, reason: 'schema' }
  if (!image) return { sampling: { step, total, media: null }, reason: 'missing-image' }
  if (image.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image)) return { sampling: null, reason: 'invalid-image' }
  const bytes = Buffer.from(image, 'base64')
  const valid = mime === 'image/jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8
    : mime === 'image/webp' ? bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
      : bytes.toString('ascii', 4, 8) === 'ftyp'
  if (!valid) return { sampling: null, reason: 'invalid-image' }
  return { sampling: { step, total, media: { source: `data:${mime};base64,${image}`, mime, receivedAt: new Date().toISOString() } }, reason: 'accepted' }
}

export function parseSampling(value: unknown, definition: WorkflowPreviewDefinition): Sampling | null {
  return inspectSampling(value, definition).sampling
}

const outputSchema = z.object({
  video_url: z.union([z.string(), z.array(z.string()).max(100)]).optional(),
  images: z.array(z.object({
    url: z.string().optional(), cos_url: z.string().optional(), fileUrl: z.string().optional()
  }).passthrough()).optional(),
  gifs: z.array(z.object({
    url: z.string().optional(), cos_url: z.string().optional(), fileUrl: z.string().optional()
  }).passthrough()).optional(),
  videos: z.array(z.object({
    url: z.string().optional(), cos_url: z.string().optional(), fileUrl: z.string().optional()
  }).passthrough()).optional()
})

export function parseOutput(node: string, output: unknown, definition: WorkflowPreviewDefinition) {
  const entry = definition.videoOutputs.find((candidate) => candidate.nodeId === node)
  const kind = entry?.kind
  const parsed = outputSchema.safeParse(output)
  if (!kind || !parsed.success) return null
  const direct = parsed.data.video_url
  const candidates = [...(parsed.data.gifs ?? []), ...(parsed.data.videos ?? []), ...(parsed.data.images ?? []),
    ...(typeof direct === 'string' ? [direct] : direct ?? []).map((url) => ({ url, cos_url: undefined, fileUrl: undefined }))]
  for (const candidate of candidates) {
    const source = candidate.cos_url ?? candidate.url ?? candidate.fileUrl
    if (source && allowedMediaUrl(source)) return { kind, media: { source, outputLabel: outputLabel(entry?.prefix), mime: 'video/mp4', receivedAt: new Date().toISOString() } satisfies PreviewMedia }
  }
  return null
}

export function allowedSocketUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'wss:' && !url.username && !url.password && (!url.port || url.port === '443') &&
      ['runninghub.cn', 'runninghub.ai'].some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
  } catch { return false }
}
