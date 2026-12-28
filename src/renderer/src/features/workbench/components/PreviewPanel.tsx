import { useEffect, useMemo, useRef, useState } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faClapperboard, faDownload, faLink, faTowerBroadcast, faVideo, faCircleNotch, faRotateRight, faPause, faPlay, faFolderOpen } from '@fortawesome/free-solid-svg-icons'
import type { PreviewKind, PreviewMedia, PreviewSnapshot } from '@contracts/preview'
import { Button } from '@/components/ui/button'
import { SelectField, SelectOption } from '@/components/ui/select-field'
import { desktop, unwrap } from '@/shared/lib/desktop'
import { recordConsumptionLabel, summarizeDraftConsumption } from '../draft-consumption'
import { PreviewVideoPlayer } from '@/shared/components/PreviewVideoPlayer'
import { visibleEarlyPreviews } from '../preview-visibility'
import { useWorkbenchUi } from '../workbench-store'

const labels: Record<PreviewKind, string> = { sampling: '实时采样', draft: '低清预览', final: '最终成片' }

function capabilityLabel(preview: PreviewSnapshot, kind: PreviewKind): string {
  if (preview.capabilities.status === 'checking') return preview.provider === 'comfyui' ? '本地工作流未保存预览能力，等待实际事件' : '正在读取线上工作流'
  if (preview.capabilities.status === 'failed') return '工作流预览能力未确认'
  if (!preview.capabilities[kind]) return kind === 'sampling' ? '未检测到采样预览节点' : `未识别${labels[kind]}节点`
  if (kind === 'sampling' && ['success', 'failed', 'cancelled'].includes(preview.remoteStatus)) return '本次未收到采样预览，无法在结束后补回'
  return `等待${labels[kind]}`
}

function useMediaSource(media: PreviewMedia | null): string | undefined {
  const [resolved, setResolved] = useState<{ original: string; source: string }>()
  useEffect(() => {
    if (!media) { setResolved(undefined); return }
    if (!media.source.startsWith('data:')) { setResolved({ original: media.source, source: media.source }); return }
    const encoded = media.source.slice(media.source.indexOf(',') + 1)
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))
    const url = URL.createObjectURL(new Blob([bytes], { type: media.mime }))
    setResolved({ original: media.source, source: url })
    return () => URL.revokeObjectURL(url)
  // 快照会重建媒体对象，以地址为身份，避免刷新时清空 src、重置播放位置。
  }, [media?.source, media?.mime])
  return resolved?.original === media?.source ? resolved?.source : undefined
}

function MediaView({ media, kind, onDuration }: { media: PreviewMedia; kind: PreviewKind; onDuration: (seconds: number) => void }) {
  const source = useMediaSource(media)
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [source])
  if (failed) return <div className="media-empty"><FontAwesomeIcon icon={faVideo} /><span>媒体无法播放，地址可能已过期</span></div>
  return media.mime === 'video/mp4'
    ? <PreviewVideoPlayer source={source} sampling={kind === 'sampling'} label={labels[kind]} onDuration={onDuration} onError={() => setFailed(true)} />
    : <img src={source} alt={labels[kind]} onError={() => setFailed(true)} />
}

interface PreviewPanelProps {
  preview: PreviewSnapshot | undefined
  predecessor?: PreviewSnapshot | undefined
  records: PreviewSnapshot[]
  onSelectRecord: (id: string | null) => void
  selectedRecord: string | null
  title: string
  onNotice: (message: string) => void
}

function PreviewSlot({ preview, kind, onNotice }: Pick<PreviewPanelProps, 'preview' | 'onNotice'> & { kind: PreviewKind }) {
  const remoteMedia = preview?.[kind] ?? null
  const archive = kind === 'final' && preview?.finalArchive?.source === remoteMedia?.source ? preview?.finalArchive : undefined
  const localAssetId = archive?.status === 'ready' ? archive.assetId : undefined
  const media = useMemo(() => remoteMedia && localAssetId ? { ...remoteMedia, source: `workbench-asset://library/${localAssetId}` }
    : preview?.provider === 'comfyui' && remoteMedia && /^https?:/.test(remoteMedia.source) ? null : remoteMedia, [remoteMedia, localAssetId, preview?.provider])
  const [downloading, setDownloading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const canRefresh = kind === 'final' && preview?.provider !== 'comfyui' && preview?.remoteStatus === 'success' && Boolean(preview.taskId)
  const extracting = refreshing || preview?.connection === 'connecting'
  async function refreshFinal() {
    if (!preview || !canRefresh || extracting) return
    setRefreshing(true)
    try {
      // 沿用原任务的输出角色快照，成片媒体事件会触发已有的本地归档流程。
      unwrap(await desktop().refreshGenerationResults(preview.id, false))
      onNotice('正在从原任务提取下载链接')
    } catch (error) {
      onNotice(error instanceof Error ? error.message : '提取成片链接失败')
    } finally { setRefreshing(false) }
  }
  const [duration, setDuration] = useState<{ source: string; seconds: number } | null>(null)
  const seconds = media && duration?.source === media.source ? duration.seconds : null
  const noSamplingAtEnd = kind === 'sampling' && !media && preview && ['success', 'failed', 'cancelled'].includes(preview.remoteStatus)
  const stale = kind === 'sampling' && Boolean(preview?.previewMonitoring?.staleSince)
  const hasConsumption = preview?.consumption?.points != null && !preview.consumption.conflictingFields.includes('points') && /^\d{8,30}$/.test(preview.taskId)
  async function download() {
    if (!preview) return
    setDownloading(true)
    try { if (unwrap(await desktop().downloadPreview(preview.id, kind))) onNotice('媒体已保存') }
    catch (error) { onNotice(error instanceof Error ? error.message : '下载失败') }
    finally { setDownloading(false) }
  }
  return <section className={`preview-slot preview-slot-${kind}`} aria-label={labels[kind]}>
    <div className="early-heading"><span><FontAwesomeIcon icon={kind === 'sampling' ? faTowerBroadcast : kind === 'draft' ? faVideo : faClapperboard} /> {labels[kind]}</span>
      <span className={stale ? 'field-error' : media ? 'text-success' : 'muted'}>{stale ? '画面已停更 · 正在轮询' : localAssetId ? '已存入素材库 · 本地播放' : archive?.status === 'downloading' ? '正在存入素材库' : media ? '可播放' : noSamplingAtEnd ? '任务已结束' : '等待中'}</span></div>
    <div className="main-media">
      {media ? <MediaView media={media} kind={kind} onDuration={(value) => setDuration({ source: media.source, seconds: value })} /> : <div className="media-empty"><FontAwesomeIcon icon={kind === 'sampling' ? faTowerBroadcast : faClapperboard} />
        <strong>{canRefresh ? extracting ? '正在提取下载链接' : '任务已完成，暂未取得成片链接' : preview ? capabilityLabel(preview, kind) : '尚无生成结果'}</strong></div>}
    </div>
    <div className="media-footer"><span className="muted">{media ? new Date(media.receivedAt).toLocaleTimeString('zh-CN') : '无可播放媒体'}
      {seconds !== null && ` · ${kind === 'sampling' ? '采样片段' : '实际'} ${seconds.toFixed(1)}秒`}
      {kind !== 'sampling' && preview?.requestedDuration !== undefined && ` · 目标 ${preview.requestedDuration}秒`}
      {kind === 'final' && hasConsumption && preview && <span className="preview-record-consumption"> · 本次 {recordConsumptionLabel(preview)}</span>}
      {kind === 'sampling' && preview?.samplingTotal ? ` · ${preview.samplingStep} / ${preview.samplingTotal}步` : ''}</span>
      <div className="button-row">
        {canRefresh && <Button variant="ghost" size="small" disabled={extracting || downloading || archive?.status === 'downloading'}
          title="重新查询原任务，取得新成片后自动存入素材库" onClick={() => void refreshFinal()}>
          <FontAwesomeIcon icon={faRotateRight} spin={extracting} />{remoteMedia ? '刷新下载链接' : '提取下载链接'}
        </Button>}
        {localAssetId && <Button variant="ghost" size="icon" title="在资源管理器中显示成片" aria-label="在资源管理器中显示成片" onClick={() => {
          void desktop().revealAsset(localAssetId).then(unwrap).catch((error: unknown) => onNotice(error instanceof Error ? error.message : '无法定位本地成片'))
        }}><FontAwesomeIcon icon={faFolderOpen} /></Button>}
        <Button variant="ghost" size="icon" title={`复制${labels[kind]} URL`} aria-label={`复制${labels[kind]} URL`} disabled={!remoteMedia || !remoteMedia.source.startsWith('https:') || (canRefresh && extracting)}
          onClick={() => { if (preview) void desktop().copyPreviewUrl(preview.id, kind).then((result) => { unwrap(result); onNotice('媒体 URL 已复制') }).catch(() => onNotice('复制失败')) }}><FontAwesomeIcon icon={faLink} /></Button>
        <Button variant="ghost" size="icon" title={`下载${labels[kind]}`} aria-label={`下载${labels[kind]}`} disabled={!media || downloading || (canRefresh && extracting)} onClick={() => void download()}>
          <FontAwesomeIcon icon={downloading ? faCircleNotch : faDownload} spin={downloading} /></Button>
      </div>
    </div>
    {archive?.status === 'failed' && <div className="inline-warning">{archive.error}<Button variant="ghost" size="small" disabled={canRefresh && extracting} title="重试保存成片到素材库" onClick={() => {
      if (preview) void desktop().retryFinalArchive(preview.id).then((result) => unwrap(result)).catch(() => onNotice('归档重试未启动，请刷新后再试'))
    }}><FontAwesomeIcon icon={faRotateRight} />重新下载到素材库</Button></div>}
    {kind === 'final' && preview?.continuityReference && <div className={`preview-continuity-status ${preview.continuityReference.status === 'failed' ? 'inline-warning' : 'muted'}`}>
      {preview.continuityReference.status === 'ready' ? '尾段视频与最后帧已存入连续镜头参考' : preview.continuityReference.status === 'processing' ? '正在准备尾段视频与最后帧' : preview.continuityReference.error}
      {preview.continuityReference.status === 'failed' && <Button variant="ghost" size="icon" title="配置引擎或重试衔接素材" aria-label="配置引擎或重试衔接素材" onClick={() => {
        void desktop().retryFinalArchive(preview.id).then((result) => unwrap(result)).catch((error: unknown) => onNotice(error instanceof Error ? error.message : '衔接素材重试未启动'))
      }}><FontAwesomeIcon icon={faRotateRight} /></Button>}
    </div>}
    {kind !== 'sampling' && seconds !== null && preview?.requestedDuration !== undefined && Math.abs(seconds - preview.requestedDuration) > 0.5 &&
      <p className="inline-warning">输出时长与提交目标不一致，请核对平台结果；不会自动重新生成。</p>}
  </section>
}

export function PreviewPanel({ preview, predecessor, title, onNotice, records, selectedRecord, onSelectRecord }: PreviewPanelProps) {
  const [outputPending, setOutputPending] = useState(false)
  const kind = useWorkbenchUi((state) => state.previewKind)
  const setKind = useWorkbenchUi((state) => state.setPreviewKind)
  const [extra, setExtra] = useState<{ record: string; value: string } | null>(null)
  const consumption = summarizeDraftConsumption(records)
  const earlyPreviews = visibleEarlyPreviews(preview)
  const defaultKind: PreviewKind = !preview || preview.remoteStatus === 'success' || preview.final ? 'final'
    : earlyPreviews.includes('sampling') ? 'sampling' : earlyPreviews.includes('draft') ? 'draft' : 'final'
  useEffect(() => {
    // 仅在换任务或默认预览阶段变化时切换，不让轮询快照反复覆盖手动选择。
    setKind(defaultKind)
    setExtra(null)
  }, [preview?.id, defaultKind, setKind])
  const outputs = (preview?.resultVideos ?? []).map((output, index) => ({ output, index }))
    .filter(({ output }) => output.source !== preview?.draft?.source && output.source !== preview?.final?.source)
  const extraValue = extra?.record === preview?.id ? extra?.value : undefined
  const outputSelection = outputs.find(({ index }) => extraValue === `output-${index}`)
  const continuous = extraValue === 'continuity' && Boolean(predecessor) && earlyPreviews.includes('sampling')
  const selectedKind = kind === 'final' || earlyPreviews.includes(kind) ? kind : 'final'
  async function outputAction(index: number, action: 'copy' | 'download') {
    if (!preview) return
    setOutputPending(true)
    try {
      if (unwrap(await desktop().taskOutputAction(preview.id, index, action))) onNotice(action === 'copy' ? '媒体 URL 已复制' : '媒体已保存')
    } catch (error) { onNotice(error instanceof Error ? error.message : '操作失败') }
    finally { setOutputPending(false) }
  }
  return <section className="review-pane preview-pane-fit">
    <div className="pane-toolbar preview-toolbar"><h2>{title}</h2>
      {consumption.knownPoints !== null
        ? <div className="draft-consumption" title={`草稿历史生成的已知消耗积分合计，共 ${consumption.knownCount} 笔`}><span className="muted">累计</span> <strong>{consumption.knownPoints}</strong> <span className="muted">积分</span></div>
        : <span className="muted">{preview ? '远端任务' : '视频预览'}</span>}
    </div>
    <div className="generation-records"><label htmlFor="generation-record">生成记录（{records.length}）</label>
      <SelectField id="generation-record" value={selectedRecord && records.some((item) => item.id === selectedRecord) ? selectedRecord : 'latest'} disabled={!records.length} onChange={(event) => onSelectRecord(event.target.value === 'latest' ? null : event.target.value)}>
        <SelectOption value="latest">最新记录{records[0] ? ` · ${records[0].stage}` : ' · 暂无'}</SelectOption>
        {records.map((record, index) => <SelectOption key={record.id} value={record.id}>{`第 ${records.length - index} 次 · ${record.submittedAt ? new Date(record.submittedAt).toLocaleString('zh-CN') : record.taskId || record.id} · ${record.stage}`}</SelectOption>)}
      </SelectField>
    </div>
    <div className="preview-kind-controls" role="group" aria-label="预览类型">
      {(['final', ...earlyPreviews] as PreviewKind[]).map((value) => <Button key={value} variant="ghost" size="small" aria-pressed={!continuous && !outputSelection && selectedKind === value} onClick={() => { setExtra(null); setKind(value) }}>{labels[value]}</Button>)}
      {earlyPreviews.includes('sampling') && predecessor && <Button variant="ghost" size="small" aria-pressed={continuous} onClick={() => { if (preview) setExtra({ record: preview.id, value: 'continuity' }) }}>连续预览</Button>}
    </div>
    {outputs.length > 0 && <SelectField aria-label="平台未分类视频输出" value={outputSelection ? extraValue : ''} onChange={(event) => { if (preview) setExtra(event.target.value ? { record: preview.id, value: event.target.value } : null) }}>
      <SelectOption value="">平台视频输出（未分类 {outputs.length}）</SelectOption>
      {outputs.map(({ index }) => <SelectOption key={index} value={`output-${index}`}>视频输出 {index + 1}</SelectOption>)}
    </SelectField>}
    <div className="review-stage">
      {continuous ? <ContinuityPreview key={`${preview?.id}-${predecessor?.id}`} predecessor={predecessor} sampling={preview?.sampling ?? null} onNotice={onNotice} />
        : outputSelection ? <section className="preview-slot" aria-label="平台视频输出"><div className="main-media"><MediaView media={outputSelection.output} kind="final" onDuration={() => undefined} /></div>
          <div className="media-footer"><span className="muted">视频输出 {outputSelection.index + 1} · 未分类</span><div className="button-row">
            <Button variant="ghost" size="icon" title="复制输出 URL" aria-label="复制输出 URL" disabled={outputPending} onClick={() => void outputAction(outputSelection.index, 'copy')}><FontAwesomeIcon icon={faLink} /></Button>
            <Button variant="ghost" size="icon" title="下载视频输出" aria-label="下载视频输出" disabled={outputPending} onClick={() => void outputAction(outputSelection.index, 'download')}><FontAwesomeIcon icon={faDownload} /></Button>
          </div></div></section>
        : <PreviewSlot key={`${preview?.id}-${selectedKind}`} preview={preview} kind={selectedKind} onNotice={onNotice} />}
    </div>
    {preview?.notice && <p className="inline-warning">{preview.notice}</p>}
    {preview?.capabilities.status === 'ready' && preview.capabilities.unclassifiedOutputs > 0 && <p className="inline-warning">存在未分类视频输出，低清与成片角色待确认。</p>}
  </section>
}

function ContinuityPreview({ predecessor, sampling, onNotice }: { predecessor: PreviewSnapshot | undefined; sampling: PreviewMedia | null; onNotice: (message: string) => void }) {
  const [enabled, setEnabled] = useState(false)
  const [phase, setPhase] = useState(0)
  const [running, setRunning] = useState(false)
  const [current, setCurrent] = useState<PreviewMedia | null>(sampling)
  const [switching, setSwitching] = useState(false)
  const previousVideo = useRef<HTMLVideoElement>(null)
  const currentVideo = useRef<HTMLVideoElement>(null)
  const latest = useRef(sampling)
  latest.current = sampling
  const previous = useMemo(() => {
    if (predecessor?.sampling?.mime === 'video/mp4') return predecessor.sampling
    if (predecessor?.finalArchive?.status === 'ready' && predecessor.finalArchive.assetId && predecessor.finalArchive.source === predecessor.final?.source) {
      return { ...predecessor.final!, source: `workbench-asset://library/${predecessor.finalArchive.assetId}` }
    }
    return predecessor?.final?.mime === 'video/mp4' ? predecessor.final : null
  }, [predecessor])
  const previousSource = useMediaSource(previous)
  const currentSource = useMediaSource(current)
  const available = Boolean(previous && sampling?.mime === 'video/mp4')
  function showCurrent() {
    if (!switching || !currentSource || !currentVideo.current || currentVideo.current.seeking || currentVideo.current.readyState < 2) return
    setSwitching(false); setPhase(1)
  }
  useEffect(() => { showCurrent() }, [switching, currentSource])
  useEffect(() => {
    if (!enabled || !running) { previousVideo.current?.pause(); currentVideo.current?.pause(); return }
    const element = phase === 0 ? previousVideo.current : currentVideo.current
    const source = phase === 0 ? previousSource : currentSource
    if (!element || !source) return
    const inactive = phase === 0 ? currentVideo.current : previousVideo.current
    inactive?.pause()
    let cancelled = false
    void element.play().catch(() => { if (!cancelled) { setRunning(false); onNotice('连续预览无法播放，请检查前序与采样媒体') } })
    return () => { cancelled = true }
  }, [enabled, running, phase, previousSource, currentSource])
  return <section className="preview-slot" aria-label="连续预览">
    <div className="early-heading"><label><input type="checkbox" checked={enabled} disabled={!available} onChange={(event) => {
      setEnabled(event.target.checked); setPhase(0); setSwitching(false); setCurrent(latest.current); setRunning(event.target.checked)
      if (previousVideo.current) previousVideo.current.currentTime = 0
    }} /> 连续预览</label><span className="muted">{!predecessor ? '未匹配到真实前序任务' : !available ? '等待可播放采样' : phase === 0 ? '上一段' : '当前采样'}</span></div>
    {enabled && <><div className="main-media" style={{ position: 'relative' }}>
      <video ref={previousVideo} src={previousSource} muted playsInline preload="auto" style={{ visibility: phase === 0 ? 'visible' : 'hidden' }} onEnded={() => {
        // 当前轮播放期间不替换采样 src，避免新采样到达时突然跳帧或重新播放。
        setCurrent(latest.current); setSwitching(true)
        if (currentVideo.current) currentVideo.current.currentTime = 0
      }} onError={() => { setRunning(false); onNotice('连续预览的前序视频不可用') }} />
      <video ref={currentVideo} src={currentSource} muted playsInline preload="auto" onSeeked={showCurrent} onLoadedData={showCurrent} onCanPlay={showCurrent} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', visibility: phase === 1 ? 'visible' : 'hidden' }} onEnded={() => {
        setPhase(0); if (previousVideo.current) previousVideo.current.currentTime = 0
      }} onError={() => { setRunning(false); onNotice('连续预览的采样视频不可用') }} />
    </div><div className="media-footer"><span className="muted">{current ? `采样 ${new Date(current.receivedAt).toLocaleTimeString('zh-CN')} · 静音预览` : '等待采样'}</span><Button variant="ghost" size="icon" title={running ? '暂停连续预览' : '播放连续预览'} aria-label={running ? '暂停连续预览' : '播放连续预览'} onClick={() => setRunning(!running)}><FontAwesomeIcon icon={running ? faPause : faPlay} /></Button></div></>}
  </section>
}
