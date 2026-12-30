import { z } from 'zod'
import { generationTargetSchema } from './generation-sources'
import { validPromptDocument } from './prompt-document'

export const videoDurationSchema = z.number().min(2).max(15).multipleOf(0.1)
export const submittedDurationSchema = z.number().min(2).max(352)
// 长镜头只在 H3 的完整格点交接，防止采样尾部与实际导出帧错位。
export const longFramesA = z.number().int().min(124).max(362).refine((n) => (n - 5) % 17 === 0)
export const longFramesNext = z.number().int().min(85).max(323).multipleOf(17)
export const videoResolutionSchema = z.enum(['480P', '720P', '1080P'])
// 两次采样共用对齐后的画布，保留 MCP 的 draft、final 字段。导出时裁掉对齐余量。
export const directorResolutions = {
  '480P': { draft: [864, 480], final: [864, 480], output: [854, 480] },
  '720P': { draft: [1280, 736], final: [1280, 736], output: [1280, 720] },
  '1080P': { draft: [1920, 1088], final: [1920, 1088], output: [1920, 1080] }
} as const satisfies Record<z.infer<typeof videoResolutionSchema>, { draft: readonly [number, number]; final: readonly [number, number]; output: readonly [number, number] }>
export const activeDirectorWorkflows = {
  single: { workflowId: '2137395484326187009', name: '普通镜头', duration: 15, videos: 0 },
  long: { workflowId: '2137394434793893890', name: '连续长镜头', duration: 25, videos: 0 },
  head: { workflowId: '2137394989670952962', name: '头部续写', duration: 10, videos: 1 },
  tail: { workflowId: '2137394954807894018', name: '尾部续写', duration: 10, videos: 1 },
  motion: { workflowId: '2137755811366653954', name: '人物迁移', duration: 5, videos: 1 },
  bridge: { workflowId: '2137395033824387073', name: '中间补段', duration: 5, videos: 2 }
} as const
// 历史动作尾接仅供旧草稿与任务回看，保留其 ID 以免落入普通视频路由。
export const directorWorkflows = {
  ...activeDirectorWorkflows,
  motionTail: { workflowId: '2137714882517757953', name: '动作尾接（历史）', duration: 5, videos: 2 }
} as const
// 旧版人物迁移配置也要排除在普通视频的默认候选之外。
export const directorWorkflowIds: readonly string[] = [
  ...Object.values(directorWorkflows).map(preset => preset.workflowId), '2137714753882648577'
]
export type DirectorMode = keyof typeof directorWorkflows
export const directorModeSchema = z.enum(Object.keys(activeDirectorWorkflows) as (keyof typeof activeDirectorWorkflows)[])
export const directorSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('single'), secondPass: z.boolean().optional(), autoStop: z.boolean().optional(), keepTail: z.boolean().optional() }),
  z.strictObject({ mode: z.literal('long'), promptB: z.string().max(50000),
    framesA: longFramesA.optional(), framesB: longFramesNext.optional(),
    segments: z.array(z.strictObject({ prompt: z.string().max(50000), frames: longFramesNext })).max(24).optional(),
    secondPass: z.boolean().optional(), autoStop: z.boolean().optional() }),
  z.strictObject({
    mode: z.literal('motion'), motionStart: z.number().min(0).max(86400).optional(),
    motionFrames: z.array(z.number().int().min(96).max(320)).min(2).max(3).nullable().optional(),
    promptB: z.string().max(50000).optional(), promptC: z.string().max(50000).optional(),
    poseEnabled: z.boolean().optional(), motionWidth: z.number().int().min(0).max(4096).optional(),
    secondPass: z.boolean().optional(), autoStop: z.boolean().optional()
  }),
  z.strictObject({ mode: z.literal('head'), secondPass: z.boolean().optional(), autoStop: z.boolean().optional() }),
  z.strictObject({ mode: z.literal('tail'), secondPass: z.boolean().optional(), autoStop: z.boolean().optional() }),
  z.strictObject({ mode: z.literal('bridge'), reverse: z.boolean().optional(), secondPass: z.boolean().optional(), autoStop: z.boolean().optional() })
])

// 续写片作为边界输入，不能占用 Ref2VA 的 Video 标签。
export const directorInputSchema = z.object({
  director: directorSchema, prompt: z.string(), references: z.array(z.object({ kind: z.string() }))
}).superRefine(({ director, references, prompt }, context) => {
  const preset = directorWorkflows[director.mode]
  if (references.filter((item) => item.kind === 'video').length !== preset.videos) {
    context.addIssue({ code: 'custom', message: preset.videos ? `${preset.name}需要 ${preset.videos} 段原片` : '当前镜头仅支持图片和音频参考' })
  }
  if (director.mode === 'motion') {
    for (const [index, text] of [prompt, director.promptB, director.promptC].entries()) {
      if (index && !text) continue
      if (!text?.includes('<Video 1>') || /<Video (?!1>)[1-9]\d*>/.test(text)) {
        context.addIssue({ code: 'custom', message: 'ABC'[index] + ' 段请仅用 <Video 1> 引用动作源' })
      }
    }
    return
  }
  if (preset.videos && /<Video [1-9]\d*>/.test(prompt)) {
    context.addIssue({ code: 'custom', message: '原片已接入续写边界，请移除提示词中的 Video 标签' })
  }
})

export const generationTimingSampleSchema = z.object({
  workflowLabel: z.string().trim().min(1).max(100),
  duration: videoDurationSchema,
  aspectRatio: z.enum(['16:9', '9:16', '1:1']),
  resolution: videoResolutionSchema,
  instance: z.enum(['default', 'plus', 'ultra']),
  images: z.number().int().min(0).max(9),
  videos: z.number().int().min(0).max(3),
  audio: z.number().int().min(0).max(3),
  minSeconds: z.number().int().min(1).max(86400),
  maxSeconds: z.number().int().min(1).max(86400)
}).refine((value) => value.minSeconds <= value.maxSeconds, { path: ['maxSeconds'], message: '最长耗时不能小于最短耗时' })

export type GenerationTimingSample = z.infer<typeof generationTimingSampleSchema>

export const videoDraftFields = z.object({
  director: z.discriminatedUnion('mode', [
    ...directorSchema.options,
    z.strictObject({ mode: z.literal('motionTail'), motionStart: z.number().min(0).max(86400).optional(),
      secondPass: z.boolean().optional(), autoStop: z.boolean().optional() })
  ]).optional(),
  // 仅供普通镜头切换时恢复，提交始终读取顶层的当前配置。
  inactiveWorkflow: z.discriminatedUnion('version', [
    z.object({ version: z.literal('legacy'), generationTarget: generationTargetSchema.optional(),
      combatEnabled: z.boolean().optional(), shotContinuity: z.enum(['independent', 'continuous']).optional(),
      nextTransition: z.enum(['cut', 'continuous']).optional(), continuityTailSeconds: z.number().int().min(1).max(5).optional() }),
    z.object({ version: z.literal('modern'), secondPass: z.boolean().optional(), autoStop: z.boolean().optional(), keepTail: z.boolean().optional() })
  ]).optional(),
  generationTarget: generationTargetSchema.optional(),
  id: z.string().uuid(),
  groupId: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(100),
  description: z.string().max(20000),
  prompt: z.string().max(50000),
  promptDocument: z.string().max(200000).refine(validPromptDocument, '富文本草稿格式不正确'),
  duration: submittedDurationSchema,
  aspectRatio: z.enum(['16:9', '9:16', '1:1']),
  resolution: videoResolutionSchema,
  instance: z.enum(['default', 'plus', 'ultra']),
  instanceMode: z.enum(['auto', 'manual']).default('manual'),
  combatEnabled: z.boolean().optional(),
  shotContinuity: z.enum(['independent', 'continuous']).optional(),
  // 描述本段到下一段的出向衔接；旧草稿缺省为切镜，不补做历史素材。
  nextTransition: z.enum(['cut', 'continuous']).optional(),
  continuityTailSeconds: z.number().int().min(1).max(5).optional(),
  timingSamples: z.array(generationTimingSampleSchema).max(20).optional()
})

export const videoDraftSchema = videoDraftFields.superRefine((draft, context) => {
  const director = draft.director
  const preset = director && directorWorkflows[director.mode]
  if (director?.mode === 'motion') {
    const parts = director.motionFrames
    if (parts && parts.reduce((sum, frames) => sum + frames, 0) !== Math.round(draft.duration * 24)) {
      context.addIssue({ code: 'custom', path: ['duration'], message: '分段净帧数之和须等于动作时长 × 24 取整' })
    }
    if ((!parts && director.promptB) || (parts?.length !== 3 && director.promptC)) {
      context.addIssue({ code: 'custom', message: '独立提示词须对应已配置的动作段落' })
    }
  }
  const motion = director?.mode === 'motion' || director?.mode === 'motionTail'
  if (motion ? draft.duration < (director.mode === 'motion' ? 2 : 3.6) || draft.duration > 40
    : preset?.videos ? draft.duration < (preset.videos === 2 ? 2 : 3.6) || draft.duration > (preset.videos === 2 ? 11.8 : 13.4)
    : director?.mode === 'long' ? draft.duration !== Math.round(((director.framesA ?? 294) + (director.framesB ?? 306) +
      (director.segments ?? []).reduce((total, item) => total + item.frames, 0)) / 24 * 1000) / 1000
    : !videoDurationSchema.safeParse(draft.duration).success) {
    context.addIssue({ code: 'custom', path: ['duration'], message: '时长与镜头模式不匹配' })
  }
  if (director && (draft.aspectRatio === '1:1' || draft.combatEnabled ||
    draft.shotContinuity === 'continuous' || draft.nextTransition === 'continuous' ||
    draft.generationTarget && (draft.generationTarget.kind !== 'rh' || !draft.generationTarget.workflowConfigId))) {
    context.addIssue({ code: 'custom', message: '导演台使用指定 RH 双采工作流，支持横版或竖版，片段内自动衔接' })
  }
})

export type VideoDraft = z.infer<typeof videoDraftSchema>
