import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { desktop, unwrap } from '@/shared/lib/desktop'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import type { z } from 'zod'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faArrowsLeftRight, faCheck, faClapperboard, faCompress, faExpand, faFilm, faFloppyDisk,
  faEye, faEyeSlash, faFolderOpen, faLock, faImage, faMicrophone, faPlay, faPlus, faRotate, faScissors, faVideo, faXmark } from '@fortawesome/free-solid-svg-icons'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { SelectField, SelectOption } from '@/components/ui/select-field'
import { confirmAction } from '@/components/ui/confirmation'
import { createPortal } from 'react-dom'
import { ReferenceMenu, tokenizeH3Syntax } from '@/features/prompt-editor'
import { AssetPicker } from '@/features/assets'
import { VoicePicker } from '@/features/voices'
import { useDraftReferences } from '@/features/references'
import { motionFramePlan } from '../../../../shared/director-plan'
import { h3PromptSchema, h3Sections } from '@contracts/h3'
import { directorInputSchema, directorResolutions, directorWorkflows, videoDraftSchema, videoResolutionSchema, type DirectorMode, type VideoDraft } from '@contracts/video'
import type { Asset } from '@contracts/assets'
import type { DraftReference, ReferenceKind } from '@contracts/references'
import { useGeneration } from './use-generation'
import { selectInstanceTier } from './instance-policy'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { LegacyWorkflowSettings, type VideoInspectorProps } from './VideoInspector'
import './director.css'

interface DirectorDeskProps extends Omit<VideoInspectorProps, 'initialTab'> {
  createSlot: HTMLSpanElement | null
  onNew: (mode: DirectorMode) => void
  children: ReactNode
}

const modes = ['single', 'long', 'head', 'tail', 'bridge', 'motion'] as const
const icons = { single: faClapperboard, long: faFilm, head: faVideo, tail: faVideo, bridge: faScissors, motion: faFilm }
type Segment = string
const segmentName = (index: number) => String.fromCharCode(65 + index)
const seconds = (frames: number) => Number((frames / 24).toFixed(3))
type Picker = { kind: ReferenceKind; replace?: DraftReference }
type Section = typeof h3Sections[number] | 'all'
const sectionNames = ['主体', '概要', '参考约束', '运镜与对白', '现场声', '配乐']

// 分节编辑仅替换当前正文，保留其他章节及用户原有的分隔换行。
function sectionRange(text: string, section: Section) {
  if (section === 'all') return null
  const headings = [...text.matchAll(/^([a-z_]+)[ \t]*:[ \t]*/gm)]
    .filter((match) => h3Sections.some((key) => match[1] === key))
  if (headings.length !== h3Sections.length || headings.some((match, index) => match[1] !== h3Sections[index])) return null
  const index = h3Sections.indexOf(section)
  const heading = headings[index]!
  const start = heading.index + heading[0].length
  const end = headings[index + 1]?.index ?? text.length
  const body = text.slice(start, end).replace(/\r?\n$/, '')
  return { body, start, end: start + body.length }
}

function PromptHighlight({ text }: { text: string }) {
  const parts: ReactNode[] = []
  let position = 0
  for (const token of tokenizeH3Syntax(text)) {
    parts.push(text.slice(position, token.from))
    parts.push(<span key={token.from} className={`prompt-syntax-${token.kind}`}>{text.slice(token.from, token.to)}</span>)
    position = token.to
  }
  return <div aria-hidden="true" className="director-highlight">{parts}{text.slice(position)}{text.endsWith('\n') && '\u200b'}</div>
}

function DeveloperDialog({ onClose, onUnlock }: { onClose: () => void; onUnlock: () => void }) {
  const field = useRef<HTMLInputElement>(null)
  const [visible, setVisible] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)

  async function verify() {
    const input = field.current
    if (!input || pending) return
    setPending(true)
    try {
      const valid = unwrap(await desktop().unlockDirector(input.value))
      if (!field.current) return
      if (valid) {
        onUnlock()
        return
      }
      setError('密码不正确，请重新输入')
      input.select()
    } catch {
      setError('暂时无法验证密码，请重试')
    } finally {
      setPending(false)
    }
  }

  return <Dialog className="director-unlock" title="解锁开发者选项" onClose={onClose}>
    <form onSubmit={(event) => { event.preventDefault(); void verify() }}>
      <label htmlFor="director-password">开发者密码</label>
      <div className="director-password" data-invalid={Boolean(error)}>
        <FontAwesomeIcon icon={faLock} />
        <Input ref={field} autoFocus required id="director-password" type={visible ? 'text' : 'password'}
          autoComplete="off" placeholder="请输入密码" readOnly={pending} onChange={() => setError('')}
          aria-invalid={Boolean(error)} aria-describedby={error ? 'director-password-error' : undefined} />
        <Button variant="ghost" size="icon" aria-label={visible ? '隐藏密码' : '显示密码'}
          onClick={() => { setVisible(!visible); field.current?.focus() }}>
          <FontAwesomeIcon icon={visible ? faEyeSlash : faEye} />
        </Button>
      </div>
      {error && <p id="director-password-error" className="field-error" role="alert">{error}</p>}
      <div className="director-unlock-actions">
        <Button variant="outline" onClick={onClose}>取消</Button>
        <Button type="submit" disabled={pending}>{pending ? '验证中…' : '解锁'}</Button>
      </div>
    </form>
  </Dialog>
}

export function DirectorDesk({ draft, projectId, saved, saving, externalChanges, onSave, onDirty, onNotice, onSubmitted,
  onNew, createSlot, children }: DirectorDeskProps) {
  const form = useForm<z.input<typeof videoDraftSchema>, unknown, VideoDraft>({ resolver: zodResolver(videoDraftSchema), defaultValues: draft })
  const { isDirty } = form.formState
  const activeDirector = form.watch('director')
  const legacy = !activeDirector
  const director: NonNullable<VideoDraft['director']> = activeDirector ?? { mode: 'single' }
  const preset = directorWorkflows[director.mode]
  const newMode = director.mode === 'motionTail' ? 'single' : director.mode
  const newLabel = `新建空白${directorWorkflows[newMode].name}草稿`
  const long = director.mode === 'long'
  const motion = director.mode === 'motion' || director.mode === 'motionTail'
  const firstOnly = director.secondPass === false
  const [previewSource, setPreviewSource] = useState<DraftReference | null>(null)
  const generation = useGeneration(projectId, draft.id, onNotice, onSubmitted)
  const references = useDraftReferences(draft.id, saved)
  const media = references.data ?? []
  const images = media.filter((item) => item.kind === 'image')
  const audio = media.filter((item) => item.kind === 'audio')
  const videos = media.filter((item) => item.kind === 'video').sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }))
  if (director.mode === 'bridge' && director.reverse) videos.reverse()
  const sharedMedia = legacy ? [...images, ...videos, ...audio] : [...images, ...audio]
  const [motionMedia, setMotionMedia] = useState<{ assetId: string; duration: number }>()
  const [picker, setPicker] = useState<Picker | null>(null)
  const [voices, setVoices] = useState(false)
  const [focus, setFocus] = useState<Segment>('A')
  const [sections, setSections] = useState<Record<Segment, Section>>({
    A: 'all',
    B: 'all',
    C: 'all'
  })
  const [expanded, setExpanded] = useState<Segment | null>(null)
  const [reviewExpanded, setReviewExpanded] = useState(false)
  const client = useQueryClient()
  const { data: developerUnlocked } = useQuery({
    queryKey: ['director-unlocked'],
    queryFn: async () => unwrap(await desktop().directorUnlocked())
  })
  const [developerPasswordOpen, setDeveloperPasswordOpen] = useState(false)
  const [importing, setImporting] = useState(false)
  const importingRef = useRef(false)
  const editors = useRef<Partial<Record<Segment, HTMLTextAreaElement | null>>>({})
  const locked = saving || importing || generation.pending || externalChanges
  useEffect(() => {
    const wakeDeveloperOptions = (event: KeyboardEvent) => {
      if (event.repeat) return
      if (!(event.ctrlKey && event.altKey && event.shiftKey && event.code === 'KeyD')) return
      event.preventDefault()
      if (!developerUnlocked) setDeveloperPasswordOpen(true)
      else onNotice('开发者选项已解锁')
    }
    window.addEventListener('keydown', wakeDeveloperOptions)
    return () => window.removeEventListener('keydown', wakeDeveloperOptions)
  }, [developerUnlocked, onNotice])
  const duration = form.watch('duration')
  const portrait = form.watch('aspectRatio') === '9:16'
  const instanceMode = form.watch('instanceMode')
  const prompt = form.watch('prompt')
  const motionPlan = director.mode === 'motion' ? director.motionFrames : undefined
  const motionIndex = motionPlan && focus.charCodeAt(0) - 65 < motionPlan.length ? focus.charCodeAt(0) - 65 : 0
  const promptB = long ? director.promptB : ''
  const extras = long ? director.segments ?? [] : []
  const frames = long ? [director.framesA ?? 294, director.framesB ?? 306, ...extras.map((item) => item.frames)] : motionPlan ?? []
  const texts = director.mode === 'motion' ? [prompt, director.promptB ?? '', director.promptC ?? '']
    : [prompt, promptB, ...extras.map((item) => item.prompt)]
  async function resizeMotionPlan(count: number) {
    if (director.mode !== 'motion' || count === (motionPlan?.length ?? 0)) return
    const total = Math.round(duration * 24)
    if (count && (!Number.isFinite(total) || total < count * 96 || total > count * 320)) {
      return onNotice(`请先将总时长调至 ${count * 4}–${seconds(count * 320)} 秒`)
    }
    const removed = texts.slice(Math.max(1, count)).some(Boolean)
    if (removed && !await confirmAction('切换分段会清除移出段落的独立提示词，是否继续？')) return
    setFocus('A')
    setExpanded(null)
    form.setValue('director', { ...director, motionFrames: count ? motionFramePlan(total, count) : null,
      promptB: count >= 2 ? director.promptB : undefined, promptC: count === 3 ? director.promptC : undefined }, { shouldDirty: true })
  }
  function setMotionFrames(count: number) {
    if (!motionPlan || motionPlan[motionIndex] === count) return
    const plan = motionPlan.map((frames, i) => i === motionIndex ? count : frames)
    form.setValue('director.motionFrames', plan, { shouldDirty: true })
    form.setValue('duration', seconds(plan.reduce((sum, frames) => sum + frames, 0)), { shouldDirty: true, shouldValidate: true })
  }
  const activePart = long ? Math.min(focus.charCodeAt(0) - 65, frames.length - 1) : 0
  function updatePlan(values: number[], parts = extras) {
    if (!long) return
    form.setValue('director', { ...director, framesA: values[0]!, framesB: values[1]!,
      segments: parts.map((part, i) => ({ ...part, frames: values[i + 2]! })) }, { shouldDirty: true })
    form.setValue('duration', seconds(values.reduce((sum, n) => sum + n, 0)), { shouldDirty: true })
  }
  function selectPart(index: number) {
    setFocus(segmentName(index))
    setExpanded(null)
  }
  function segmentCard(index: number) {
    const start = frames.slice(0, index).reduce((sum, n) => sum + n, 0)
    return promptCard(segmentName(index), segmentName(index) + (index ? ' 段 · 续写' : ' 段 · 起镜'),
      seconds(start) + ' – ' + seconds(start + frames[index]!) + ' s')
  }

  useEffect(() => { form.reset(draft) }, [draft, form])
  useEffect(() => { onDirty(isDirty) }, [isDirty, onDirty])

  function switchWorkflow(version: string) {
    if (!version || locked || director.mode !== 'single') return
    if (version === (legacy ? 'legacy' : 'modern')) return
    const current = form.getValues()
    const previous = current.inactiveWorkflow
    if (legacy) {
      if (saved && (!references.data || references.error)) return onNotice('请等待参考素材载入后再切换')
      if (current.aspectRatio === '1:1') return onNotice('新版支持横屏和竖屏，请先调整画面比例')
      if (videos.length || /<Video [1-9]\d*>/.test(current.prompt)) return onNotice('新版普通镜头仅支持图片和音频，请先移除视频引用和对应标签')
    }
    // 整体切换，避免表单库逐字段比较已清空的路由或导演配置。
    const restore = !legacy && previous?.version === 'legacy' ? previous : undefined
    const modern = previous?.version === 'modern' ? previous : undefined
    form.reset({
      ...current,
      inactiveWorkflow: legacy
        ? { version: 'legacy', generationTarget: current.generationTarget, combatEnabled: current.combatEnabled,
            shotContinuity: current.shotContinuity, nextTransition: current.nextTransition, continuityTailSeconds: current.continuityTailSeconds }
        : { version: 'modern', secondPass: director.secondPass, autoStop: director.autoStop, keepTail: director.keepTail },
      director: legacy ? { mode: 'single', secondPass: modern?.secondPass, autoStop: modern?.autoStop, keepTail: modern?.keepTail } : undefined,
      generationTarget: restore?.generationTarget,
      combatEnabled: restore?.combatEnabled,
      shotContinuity: restore?.shotContinuity,
      nextTransition: restore?.nextTransition,
      continuityTailSeconds: restore?.continuityTailSeconds
    }, { keepDefaultValues: true })
  }

  function normalize(value: VideoDraft): VideoDraft {
    return { ...value, generationTarget: legacy ? value.generationTarget : undefined, instance: selectInstanceTier(value, images.length),
      promptDocument: value.prompt === draft.prompt ? value.promptDocument : '' }
  }

  async function persist() {
    if (externalChanges) throw new Error('请先重新载入镜头')
    if (saved && !isDirty) return
    const value = videoDraftSchema.safeParse(form.getValues())
    if (!value.success) throw new Error(value.error.issues[0]?.message ?? '请检查镜头参数')
    await onSave(normalize(value.data))
  }

  async function updateMedia(action: () => Promise<unknown>) {
    if (locked || importingRef.current) throw new Error('请等待当前操作完成')
    importingRef.current = true
    setImporting(true)
    try { await action() }
    finally { importingRef.current = false; setImporting(false) }
  }

  function report(error: unknown) { onNotice(error instanceof Error ? error.message : '操作失败，请重新载入镜头') }
  function importFiles(kind: ReferenceKind) {
    void updateMedia(async () => { await persist(); await references.importFiles(kind) }).catch(report)
  }
  function replaceLocalVideo(reference: DraftReference) {
    void updateMedia(async () => {
      if (await references.replaceLocalVideo(reference)) onNotice(`已替换 ${reference.label}`)
    }).catch(report)
  }
  function drop(event: DragEvent<HTMLElement>) {
    const files = Array.from(event.dataTransfer.files)
    if (!files.length) return
    event.preventDefault()
    const added = files.filter((file) => file.type.startsWith('video/') || /\.(mp4|mov|avi|mkv)$/i.test(file.name))
    if (videos.length + added.length > (legacy ? 3 : preset.videos)) return onNotice('原片数量与镜头模式不符')
    void updateMedia(() => references.dropFiles(files, projectId, persist)).catch(report)
  }
  async function pick(asset: Asset) {
    await updateMedia(async () => {
      await persist()
      if (picker?.replace) await references.replace(picker.replace, asset.id, asset.updatedAt)
      else await references.attach(asset.id)
    })
  }
  async function remove(item: DraftReference) {
    if (texts.some((text) => text.includes(item.label))) return onNotice('请先移除提示词中的引用标签')
    if (!await confirmAction(`解除「${item.name}」的关联？`)) return
    await updateMedia(async () => { await persist(); await references.remove(item.id) })
  }

  function changeText(segment: Segment, value: string) {
    const full = texts[segment.charCodeAt(0) - 65] ?? ''
    const range = sectionRange(full, sections[segment] ?? 'all')
    const replaceAll = range && h3PromptSchema.safeParse(value).success
    if (replaceAll) setSections((previous) => ({ ...previous, [segment]: 'all' }))
    const next = range && !replaceAll ? full.slice(0, range.start) + value + full.slice(range.end) : value
    if (director.mode === 'motion' && segment === 'C') {
      form.setValue('director.promptC', next, { shouldDirty: true })
      return
    }
    if (segment !== 'A' && segment !== 'B') {
      form.setValue('director.segments', extras.map((part, i) => segmentName(i + 2) === segment ? { ...part, prompt: next } : part), { shouldDirty: true })
      return
    }
    form.setValue(segment === 'A' ? 'prompt' : 'director.promptB', next, { shouldDirty: true })
  }
  function insert(text: string) {
    const editor = editors.current[focus]
    if (!editor) return
    const offset = editor.selectionStart
    changeText(focus, editor.value.slice(0, offset) + text + editor.value.slice(editor.selectionEnd))
    editor.focus()
    requestAnimationFrame(() => editor.setSelectionRange(offset + text.length, offset + text.length))
  }

  function promptCard(segment: Segment, title: string, time: string) {
    if (expanded && expanded !== segment) return null
    const value = texts[segment.charCodeAt(0) - 65] ?? ''
    const shared = motionPlan && segment !== 'A' && !value
    const range = sectionRange(value, sections[segment] ?? 'all')
    return <article key={segment} className="director-script" data-active={focus === segment}>
      <header><strong>{title}</strong><span>{time}</span>
        {long && <SelectField aria-label={segment + ' 段时长'} value={String(frames[segment.charCodeAt(0) - 65])}
          onChange={(event) => updatePlan(frames.map((n, i) => segmentName(i) === segment ? Number(event.target.value) : n))}>
          {Array.from({ length: 15 }, (_, i) => (segment === 'A' ? 124 : 85) + i * 17).map((count) =>
            <SelectOption key={count} value={String(count)}>{seconds(count)} 秒</SelectOption>)}
        </SelectField>}
        {shared && <Button size="small" variant="outline" onClick={() => changeText(segment, prompt)}>复制 A 段</Button>}
        {!value && <Button variant="ghost" size="small" onClick={() => changeText(segment, h3Sections.map((section) => section + ': ').join('\n'))}>六节模板</Button>}
        <Button variant="ghost" size="small" onClick={() => {
          const content = shared ? prompt : value
          const check = h3PromptSchema.safeParse(content)
          const missing = [...content.matchAll(/<(Picture|Video|Audio) [1-9]\d*>/g)].find(([label]) => !media.some((item) => item.label === label))
          const inputs = directorInputSchema.safeParse({ director, references: media, prompt: motionPlan ? prompt : value })
          if (motion && !inputs.success) onNotice(inputs.error.issues[0]?.message ?? '请核对动作参考')
          else if (!legacy && !motion && /<Video [1-9]\d*>/.test(value)) onNotice('原片由续写边界传入，请移除 Video 标签')
          else if (!check.success) onNotice(check.error.issues[0]?.message ?? '请检查六节结构')
          else onNotice(missing ? `未绑定 ${missing[0]}` : `${title} · 六节结构完整`)
        }}><FontAwesomeIcon icon={faCheck} />检查</Button>
        <Button variant="ghost" size="icon" title={expanded ? '恢复编辑' : '放大编辑'} onClick={() => {
          setFocus(segment); setExpanded(expanded ? null : segment)
        }}><FontAwesomeIcon icon={expanded ? faCompress : faExpand} /></Button>
      </header>
      {sectionRange(value, 'summary') && <nav className="director-sections" aria-label={title + '分节编辑'}>
        {(['all', ...h3Sections] as const).map((section, index) =>
          <Button variant="unstyled" key={section} aria-pressed={section === (range ? sections[segment] : 'all')}
            onClick={() => {
              setSections((previous) => ({ ...previous, [segment]: section }))
              setFocus(segment)
              requestAnimationFrame(() => editors.current[segment]?.focus())
            }}>{index ? sectionNames[index - 1] : '全文'}</Button>)}
      </nav>}
      <div className="director-text" key={range ? sections[segment] : 'all'}>
        <PromptHighlight text={range?.body ?? value} />
        <Textarea ref={(node) => { editors.current[segment] = node }} aria-label={title} value={range?.body ?? value} spellCheck={false}
          onScroll={({ currentTarget }) => {
            const highlight = currentTarget.previousElementSibling
            if (highlight) highlight.scrollTop = currentTarget.scrollTop
          }}
          onFocus={() => setFocus(segment)} onChange={(event) => changeText(segment, event.target.value)}
          placeholder={shared ? '留空沿用 A 段，或填写本段完整六节提示词。' : segment !== 'A' ? '承接上一段末尾的动作、机位和速度，继续描写运镜与对白…' : '填写镜头动作、运镜与对白，或插入全能参考六节模板…'} />
      </div>
    </article>
  }

  function boundary(index: number, title: string) {
    const item = motion ? videos.find(video => video.label === `<Video ${index + 1}>`) : videos[index]
    const action = motion && index === 0
    const start = director.mode === 'motion' || director.mode === 'motionTail' ? director.motionStart ?? 0 : 0
    const available = action && motionMedia && motionMedia.assetId === item?.assetId
      ? Math.min(40 * 24, Math.round(motionMedia.duration * 24) - Math.round(start * 24)) : 0
    return <section className="director-source">
      {item ? <>
        <Button variant="unstyled" className="director-thumbnail" title={`播放 ${item.name}`} onClick={() => setPreviewSource(item)}>
          <video key={item.assetId} muted preload="metadata" src={`workbench-asset://library/${item.assetId}#t=0.01`}
            onLoadedMetadata={action ? (event) => {
              const length = event.currentTarget.duration
              if (Number.isFinite(length)) setMotionMedia({ assetId: item.assetId, duration: length })
            } : undefined} />
          <FontAwesomeIcon icon={faPlay} />
        </Button>
        <div className="director-source-info">
          <strong>{title}</strong>
          <span title={item.name}>{item.name}</span>
        </div>
        {action && motionMedia?.assetId === item.assetId && <Button size="small" variant="ghost"
          title="使用可用时长" disabled={Boolean(motionPlan) || available < (director.mode === 'motion' ? 48 : 87)}
          onClick={() => form.setValue('duration', seconds(available), { shouldDirty: true, shouldValidate: true })}>
          源片 {motionMedia.duration.toFixed(2)} 秒 · 取 {motionPlan ? duration : seconds(Math.max(0, available))} 秒
        </Button>}
        <Button variant="ghost" size="icon" title="从本地替换" onClick={() => replaceLocalVideo(item)}><FontAwesomeIcon icon={faFolderOpen} /></Button>
        <Button variant="ghost" size="icon" title="从素材库替换" onClick={() => setPicker({ kind: 'video', replace: item })}><FontAwesomeIcon icon={faRotate} /></Button>
        <Button variant="ghost" size="icon" title={action ? '解除动作源' : '解除原片'} onClick={() => void remove(item).catch(report)}><FontAwesomeIcon icon={faXmark} /></Button>
      </> : <>
        <FontAwesomeIcon icon={faVideo} />
        <strong>{title}</strong>
        {index > videos.length ? <span>{motion ? '先选择动作源' : '先选择左片'}</span> : <>
          <Button size="small" variant="outline" onClick={() => importFiles('video')}>本地视频</Button>
          <Button size="small" variant="ghost" onClick={() => setPicker({ kind: 'video' })}>素材库</Button>
        </>}
      </>}
    </section>
  }

  return <section className="director-desk" data-review-expanded={reviewExpanded} onDragOver={(event) => {
    if (event.dataTransfer.types.includes('Files')) event.preventDefault()
  }} onDrop={drop}>
    <div className="director-editor" data-expanded={Boolean(expanded)}>
    <nav className="director-create" aria-label="新建镜头">
      {createSlot && createPortal(
        <Button variant="ghost" size="icon" title={newLabel} aria-label={newLabel} disabled={locked} onClick={() => onNew(newMode)}>
          <FontAwesomeIcon icon={faPlus} />
        </Button>, createSlot)}
      {modes.map((mode) => <Button key={mode} variant="unstyled" data-current={director.mode === mode} disabled={locked}
        title={`新建${directorWorkflows[mode].name}`} onClick={() => onNew(mode)}>
        <FontAwesomeIcon icon={icons[mode]} />{directorWorkflows[mode].name}
      </Button>)}
    </nav>
    {externalChanges && <p className="field-error">MCP 或其他窗口已更新镜头，请用顶部按钮重新载入。</p>}
    <form className="director-form" onSubmit={form.handleSubmit((value) => onSave(normalize(value)).catch(report),
      () => onNotice('请检查镜头名称、时长和提示词长度'))}>
      <fieldset disabled={locked} onPaste={(event) => {
        const images = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/'))
        if (!images.length) return
        event.preventDefault()
        void updateMedia(() => references.pasteImages(images, persist)).catch(report)
      }}>
        <div className="director-heading">
          <Input aria-label="镜头名称" maxLength={100} {...form.register('title')} />
          <span className="muted">{isDirty || !saved ? '未保存' : '已保存'}</span>
          <Button variant="outline" type="submit" disabled={saved && !isDirty}><FontAwesomeIcon icon={faFloppyDisk} />保存</Button>
          {director.mode === 'motionTail' ? <span className="muted">历史动作尾接 · 仅供回看</span> :
          <Button disabled={!saved || !references.data || Boolean(references.error)}
            title={!saved ? '请先添加参考素材并保存镜头' : references.error ? '请重新载入参考素材' : legacy ? '按所选路由提交' : '自动匹配可用账号'}
            onClick={() => void form.handleSubmit((value) => generation.submit(normalize(value), onSave), () => onNotice('请检查镜头名称、时长和提示词长度'))()}>
            <FontAwesomeIcon icon={faPlay} />{generation.pending ? '提交中' : frames.length ? '生成全部 ' + frames.length + ' 段' : '提交生成'}
          </Button>}
        </div>
        {director.mode === 'single' && <div className="director-settings director-workflow">
          <ToggleGroup type="single" aria-label="普通镜头工作流" value={legacy ? 'legacy' : 'modern'} disabled={locked} onValueChange={switchWorkflow}>
            <ToggleGroupItem value="modern">新版工作流</ToggleGroupItem>
            <ToggleGroupItem value="legacy">旧版工作流</ToggleGroupItem>
          </ToggleGroup>
          {legacy && <LegacyWorkflowSettings form={form} disabled={locked} />}
        </div>}
        <div className="director-settings">
          <SelectField aria-label="比例" value={form.watch('aspectRatio')} onChange={(e) => form.setValue('aspectRatio', videoDraftSchema.shape.aspectRatio.parse(e.target.value), { shouldDirty: true })}>
            <SelectOption value="16:9">横屏 16:9</SelectOption><SelectOption value="9:16">竖屏 9:16</SelectOption>
            {legacy && <SelectOption value="1:1">方形 1:1</SelectOption>}
          </SelectField>
          <SelectField aria-label="成片分辨率" value={form.watch('resolution')} onChange={(e) =>
            form.setValue('resolution', videoResolutionSchema.parse(e.target.value), { shouldDirty: true })}>
            {videoResolutionSchema.options.map((resolution) => {
              if (legacy) return <SelectOption key={resolution} value={resolution}>{resolution}</SelectOption>
              const [width, height] = directorResolutions[resolution].output
              return <SelectOption key={resolution} value={resolution}>{resolution} · {portrait ? height : width}×{portrait ? width : height}</SelectOption>
            })}
          </SelectField>
          {!legacy && <label title="一采按所选分辨率生成，开启后在相同尺寸精修画面">
            <Checkbox checked={!firstOnly} disabled={locked}
              onCheckedChange={(value) => form.setValue('director.secondPass', value === true, { shouldDirty: true })} />
            二采精修
          </label>}
          {!legacy && developerUnlocked && <label title="完整成片归档后请求终止等待">
            <Checkbox checked={director.autoStop === true} disabled={locked}
              onCheckedChange={(value) => form.setValue('director.autoStop', value === true, { shouldDirty: true })} />
            自动终止
          </label>}
          <SelectField aria-label="实例" value={instanceMode === 'auto' ? 'auto' : form.watch('instance')} onChange={(e) => {
            form.setValue('instanceMode', e.target.value === 'auto' ? 'auto' : 'manual', { shouldDirty: true })
            if (e.target.value !== 'auto') form.setValue('instance', videoDraftSchema.shape.instance.parse(e.target.value), { shouldDirty: true })
          }}>
            <SelectOption value="auto">自动档位</SelectOption><SelectOption value="default">Lite</SelectOption>
            <SelectOption value="plus">Plus</SelectOption><SelectOption value="ultra">Ultra</SelectOption>
          </SelectField>
          {director.mode === 'single' && <label>时长<Input type="number" min={2} max={15} step={0.1}
            {...form.register('duration', { valueAsNumber: true })} /> 秒</label>}
          {long && <strong>{frames.length} 段 · {duration} 秒</strong>}
          {motion && <>
            <label>动作起点<Input type="number" min={0} max={86400} step="any"
              {...form.register('director.motionStart', { setValueAs: (value) => Number(value || 0) })} placeholder="0" /> 秒</label>
            {motionPlan ? <strong>{duration} 秒</strong> :
              <label>动作时长<Input type="number" min={director.mode === 'motion' ? 2 : 3.6} max={40} step="any"
                {...form.register('duration', { valueAsNumber: true })} /> 秒</label>}
            {director.mode === 'motion' && <>
              <SelectField aria-label="动作分段" value={String(motionPlan?.length ?? 0)}
                onChange={(event) => void resizeMotionPlan(Number(event.target.value))}>
                <SelectOption value="0">自动分段</SelectOption>
                <SelectOption value="2">固定两段</SelectOption>
                <SelectOption value="3">固定三段</SelectOption>
              </SelectField>
              <label><Checkbox checked={director.poseEnabled ?? true} disabled={locked}
                onCheckedChange={value => form.setValue('director.poseEnabled', value === true, { shouldDirty: true })} />身体骨架</label>
              <label title="动作视频的读取宽度，0 表示原宽">参考宽度<Input type="number" min={0} max={4096} placeholder="默认"
                {...form.register('director.motionWidth', { setValueAs: value => value === '' || value == null ? undefined : Number(value) })} /></label>
            </>}
          </>}
          {!motion && preset.videos > 0 && <label>新增约 <Input type="number" step={0.1} min={preset.videos === 2 ? 2 : 3.6} max={preset.videos === 2 ? 11.8 : 13.4}
            {...form.register('duration', { valueAsNumber: true })} /> 秒</label>}
          {!legacy && <span className="muted">{preset.videos && director.mode !== 'motion' ? '原片 24 fps · 至少 39 帧' : '24 fps'}</span>}
        </div>
        <div className="director-media">
          <strong>参考素材</strong>
          {legacy && <Button variant="ghost" size="small" disabled={videos.length >= 3} onClick={() => importFiles('video')}><FontAwesomeIcon icon={faVideo} />视频 {videos.length}/3</Button>}
          {motion && <Button variant="ghost" size="small" disabled={!videos.some(video => video.label === '<Video 1>')}
            onClick={() => insert('<Video 1>')}><FontAwesomeIcon icon={faVideo} />插入动作引用</Button>}
          <Button variant="ghost" size="small" disabled={images.length >= 9} onClick={() => importFiles('image')}><FontAwesomeIcon icon={faImage} />图片 {images.length}/9</Button>
          <Button variant="ghost" size="small" disabled={audio.length >= 3} onClick={() => importFiles('audio')}><FontAwesomeIcon icon={faMicrophone} />音频 {audio.length}/3</Button>
          <SelectField aria-label="从素材库添加" value="" onChange={(event) => {
            if (event.target.value === 'voices') setVoices(true)
            else setPicker({ kind: event.target.value === 'video' ? 'video' : event.target.value === 'audio' ? 'audio' : 'image' })
          }}><SelectOption value="">素材库</SelectOption><SelectOption value="image">参考图</SelectOption><SelectOption value="audio">音频</SelectOption>{legacy && <SelectOption value="video">视频</SelectOption>}<SelectOption value="voices">公共音色</SelectOption></SelectField>
          {sharedMedia.length > 0 && <div className="director-chips">
            {sharedMedia.map((item) => <ReferenceMenu key={item.id} reference={item} className="director-reference"
              disabled={locked} busy={importing} plainTextDrag insertReference={insert}
              onReplace={(reference) => setPicker({ kind: reference.kind, replace: reference })}
              onReplaceLocalVideo={replaceLocalVideo}
              onReveal={(id) => void references.reveal(id).catch(report)}
              onRemove={(reference) => void remove(reference).catch(report)}>
              <Button variant="unstyled" title={`预览 ${item.name} · 拖入提示词插入引用，右键管理素材`} onClick={() => setPreviewSource(item)}>
                {item.kind === 'image' ? <img draggable={false} src={`workbench-asset://library/${item.assetId}`} alt="" /> : <FontAwesomeIcon icon={item.kind === 'video' ? faVideo : faMicrophone} />}
                <span>{item.label.slice(1, -1)}</span>
              </Button>
            </ReferenceMenu>)}
          </div>}
        </div>
        {references.error && <span className="field-error">{references.error.message}</span>}
        {form.formState.errors.duration && <span className="field-error">{director.mode === 'single' ? '时长须为 2–15 秒，最多一位小数' :
          motion ? (director.mode === 'motion' ? '动作时长为 2–40 秒' : '动作时长为 3.6–40 秒') : long ? '请检查分段时长' : '新增时长范围为 ' + (preset.videos === 2 ? '2–11.8' : '3.6–13.4') + ' 秒'}</span>}
        {motionPlan && <div className="director-settings">
          <div className="director-parts" aria-label="动作段落">
            {motionPlan.map((count, index) => <Button key={index} size="small" aria-pressed={motionIndex === index} variant={motionIndex === index ? 'outline' : 'ghost'}
              onClick={() => selectPart(index)}>{segmentName(index)} · {seconds(count)} 秒</Button>)}
          </div>
          <label>净帧数<Input type="number" min={96} max={320} step={1}
            key={motionIndex + '-' + motionPlan[motionIndex]} defaultValue={motionPlan[motionIndex]}
            onBlur={event => {
              const count = event.target.valueAsNumber
              if (!Number.isInteger(count) || count < 96 || count > 320) {
                event.target.value = String(motionPlan[motionIndex])
                onNotice('每段净帧数须为 96–320 的整数')
              } else setMotionFrames(count)
            }} /></label>
          <span className="muted">每秒 24 帧 · 接缝自动去重 39 帧</span>
        </div>}
        {long && <div className="director-plan">
          <div className="director-parts" aria-label="长镜头分段">
            {frames.map((count, i) => <Button key={i} size="small" aria-pressed={activePart === i} variant={activePart === i ? 'outline' : 'ghost'}
              onClick={() => selectPart(i)}>{segmentName(i)} · {seconds(count)}s</Button>)}
          </div>
          <Button size="small" variant="outline" title="最多 26 段，提交时从头生成全部段落" disabled={frames.length >= 26} onClick={() => {
            updatePlan([...frames, 306], [...extras, { prompt: '', frames: 306 }])
            selectPart(frames.length)
          }}><FontAwesomeIcon icon={faPlus} />追加一段</Button>
          {extras.length > 0 && <Button size="small" variant="ghost" onClick={async () => {
            if (extras.at(-1)?.prompt && !await confirmAction('移除末段及其提示词？')) return
            updatePlan(frames.slice(0, -1), extras.slice(0, -1))
            selectPart(frames.length - 2)
          }}>移除末段</Button>}
        </div>}
        <div className="director-sequence">
          {!expanded && preset.videos > 0 && <div className="director-sources">
            {motion && boundary(0, '动作源 · <Video 1>')}
            {director.mode === 'motionTail' && boundary(1, '剧情原片 · 取尾部')}
            {(director.mode === 'tail' || director.mode === 'bridge') && boundary(0, director.mode === 'bridge' ? '左片 · 取尾部' : '原片 · 从片尾续写')}
            {director.mode === 'bridge' && <Button variant="ghost" size="icon" disabled={videos.length !== 2} title="互换左右片"
              onClick={() => form.setValue('director.reverse', !director.reverse, { shouldDirty: true })}><FontAwesomeIcon icon={faArrowsLeftRight} /></Button>}
            {(director.mode === 'head' || director.mode === 'bridge') && boundary(director.mode === 'head' ? 0 : 1, director.mode === 'bridge' ? '右片 · 取开头' : '原片 · 向片头续写')}
          </div>}
          {long ? segmentCard(activePart) : motionPlan ? segmentCard(motionIndex) : promptCard('A', motion ? '动作迁移提示词' : preset.videos ? '新增段提示词' : '镜头提示词', (duration || '—') + ' s')}
        </div>
      </fieldset>
    </form>
    </div>
    <div className="director-review">
      <header>
        <strong>采样与成片</strong>
        {long && <span>{frames.length} 段 · 每处接缝去重 39 帧</span>}
        <Button variant="unstyled" className="director-review-toggle" aria-pressed={reviewExpanded}
          onClick={() => setReviewExpanded(!reviewExpanded)}>
          <FontAwesomeIcon icon={reviewExpanded ? faCompress : faExpand} />{reviewExpanded ? '恢复编辑' : '放大回看'}
        </Button>
      </header>
      {children}
    </div>
    {previewSource && <Dialog title={previewSource.name} className="director-source-dialog" onClose={() => setPreviewSource(null)}>
      {previewSource.kind === 'image'
        ? <img src={`workbench-asset://library/${previewSource.assetId}`} alt={previewSource.name} />
        : previewSource.kind === 'audio'
          ? <audio src={`workbench-asset://library/${previewSource.assetId}`} autoPlay controls />
          : <video src={`workbench-asset://library/${previewSource.assetId}`} autoPlay controls />}
    </Dialog>}
    {developerPasswordOpen && <DeveloperDialog onClose={() => setDeveloperPasswordOpen(false)}
      onUnlock={() => { client.setQueryData(['director-unlocked'], true); setDeveloperPasswordOpen(false) }} />}
    {picker && <AssetPicker projectId={projectId} requiredKind={picker.kind} replacing={Boolean(picker.replace)} onPick={pick} onClose={() => setPicker(null)} />}
    {voices && <VoicePicker onClose={() => setVoices(false)} onPick={async (assetId) => {
      await updateMedia(async () => { await persist(); await references.attach(assetId) })
    }} />}
  </section>
}
