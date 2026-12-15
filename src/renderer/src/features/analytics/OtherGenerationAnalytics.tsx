import { useQuery } from '@tanstack/react-query'
import type { ImageNode } from '@contracts/image-generation'
import { desktop, unwrap } from '@/shared/lib/desktop'
import { sumDecimals } from '../../../../shared/decimal-sum'
import { EChart } from './EChart'
import { groupRecords, localDay } from './video-statistics'

const audioLabels = {
  preparing: '准备中', submitting: '提交中', unknown: '受理待核对', running: '生成中',
  downloading: '下载中', success: '已完成', failed: '失败', 'download-error': '下载失败'
}
const imageLabels = {
  draft: '草稿', queued: '排队中', preparing: '准备中', generating: '生成中', downloading: '下载中',
  saved: '已保存', not_submitted: '提交失败', acceptance_unknown: '受理待核对',
  output_unavailable: '结果不可用', resolved: '已解除'
}

function StatusBars<T extends string>({ labels, statuses }: { labels: Record<T, string>; statuses: T[] }) {
  const groups = [...groupRecords(statuses, (status) => status)].map(([status, items]) => ({
    label: labels[status], total: items.length
  })).sort((left, right) => right.total - left.total)
  if (!groups.length) return <p className="analytics-chart-empty muted">当前范围内暂无任务</p>
  return <EChart label="按任务状态统计数量的条形图" option={{
    tooltip: { trigger: 'axis', renderMode: 'richText' },
    grid: { left: 88, right: 20, top: 10, bottom: 30 },
    xAxis: { type: 'value', minInterval: 1 },
    yAxis: { type: 'category', inverse: true, data: groups.map((group) => group.label) },
    series: [{ type: 'bar', itemStyle: { color: '#098b91' }, barMaxWidth: 22, data: groups.map((group) => group.total) }]
  }} />
}

export function OtherGenerationAnalytics({ projectId, accountId, projectIds, from, to }: {
  projectId: string; accountId: string; projectIds: string[]; from: string; to: string
}) {
  const audio = useQuery({
    queryKey: ['workflow-runs', 'analytics-audio'],
    queryFn: async () => unwrap(await desktop().listWorkflowRuns()).filter((run) => run.kind === 'audio'),
    retry: false
  })
  const scopes = projectId ? [projectId] : [null, ...projectIds]
  const images = useQuery({
    queryKey: ['analytics', 'image-tasks', scopes],
    queryFn: async () => {
      const nodes: ImageNode[] = []
      // 复用画板和节点查询，逐项目读取以避免同时打开大量 IPC 请求。
      for (const scope of scopes) {
        const boards = unwrap(await desktop().imageBoards(scope))
        for (const board of boards) nodes.push(...unwrap(await desktop().imageNodes(board.id)))
      }
      return nodes
    },
    retry: false
  })
  const inRange = (date: string) => {
    const day = localDay(date)
    return (!from || day >= from) && (!to || Boolean(day && day <= to))
  }
  const sounds = (audio.data ?? []).filter((run) => (!accountId || run.accountId === accountId) && inRange(run.createdAt))
  const points = sounds.flatMap((run) => run.points == null ? [] : [run.points])
  const seconds = sounds.flatMap((run) => run.executionSeconds == null ? [] : [run.executionSeconds])
  const pictures = (images.data ?? []).filter((node) => node.status !== 'draft' && !node.deletedAt && inRange(node.submittedAt ?? node.createdAt))
  return <section className="analytics-section">
    <h3>声音与图片任务</h3>
    <div className="analytics-charts analytics-charts-even">
      <section className="analytics-card">
        <h3>声音工作流</h3>
        <p className="muted">声音历史为公共记录，按账号和运行日期筛选。</p>
        {audio.error && <p className="field-error" role="alert">{audio.error.message}</p>}
        {audio.isPending && <p role="status">正在读取声音任务…</p>}
        {audio.data && <>
          <StatusBars labels={audioLabels} statuses={sounds.map((run) => run.status)} />
          <p>已知积分 {points.length ? sumDecimals(points) : '—'} · 已记录耗时 {seconds.length
            ? `${seconds.reduce((sum, value) => sum + value, 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} 秒` : '—'}</p>
        </>}
      </section>
      <section className="analytics-card">
        <h3>图片生成</h3>
        <p className="muted">按项目和日期筛选。图片生成使用独立账号池。</p>
        {images.error && <p className="field-error" role="alert">{images.error.message}</p>}
        {images.isPending && <p role="status">正在读取图片任务…</p>}
        {images.data && <StatusBars labels={imageLabels} statuses={pictures.map((node) => node.status)} />}
      </section>
    </div>
  </section>
}
