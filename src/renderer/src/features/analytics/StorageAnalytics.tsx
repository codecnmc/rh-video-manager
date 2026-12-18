import { VirtualList } from '@/components/ui/virtual-list'
import { useQuery } from '@tanstack/react-query'
import { desktop, unwrap } from '@/shared/lib/desktop'
import { EChart } from './EChart'
import { groupRecords } from './video-statistics'

const kinds = { video: '视频', image: '图片', audio: '音频' }
const colors = ['#098b91', '#739bca', '#dca44d']
const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']

function formatBytes(bytes: number) {
  const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(bytes, 1)) / 10))
  return `${(bytes / 1024 ** index).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${units[index]}`
}

export function StorageAnalytics({ projectId, projects }: { projectId: string; projects: ReadonlyMap<string, string> }) {
  const assets = useQuery({
    queryKey: ['assets', 'analytics-storage', projectId],
    queryFn: async () => {
      const filter = projectId ? { projectId } : {}
      const results = await Promise.all([desktop().listAssets(filter), desktop().listAssets({ ...filter, archived: true })])
      return results.flatMap((result) => unwrap(result)).filter((asset) => asset.kind !== 'prompt')
    },
    retry: false
  })
  const files = assets.data ?? []
  const total = files.reduce((sum, asset) => sum + asset.size, 0)
  const byKind = Object.entries(kinds).map(([kind, name], index) => {
    const matching = files.filter((asset) => asset.kind === kind)
    return { name, value: matching.reduce((sum, asset) => sum + asset.size, 0), count: matching.length, itemStyle: { color: colors[index] ?? '#098b91' } }
  })
  const scopes = [...groupRecords(files, (asset) => asset.projectId).entries()].map(([id, group]) => ({
    id: id ?? 'public',
    name: id ? projects.get(id) ?? `历史项目 ${id.slice(0, 8)}` : '公共素材',
    value: group.reduce((sum, asset) => sum + asset.size, 0), count: group.length
  })).sort((left, right) => right.value - left.value)
  const topScopes = scopes.slice(0, 8)
  return <section className="analytics-section">
    <div className="analytics-section-heading"><h3>素材空间占用</h3>
      {assets.data && <strong>{formatBytes(total)} · {files.length.toLocaleString('zh-CN')} 个文件</strong>}
    </div>
    <p className="muted">按当前项目筛选统计素材库登记的文件大小，含已归档素材。日期和账号筛选仅用于任务统计。</p>
    {assets.error && <p className="field-error" role="alert">读取素材失败：{assets.error.message}</p>}
    {assets.isPending && <p role="status">正在读取素材…</p>}
    {assets.data && (files.length ? <div className="analytics-charts analytics-charts-even">
      <section className="analytics-card"><h3>按素材类型</h3>
        {total > 0 && <EChart label="按素材类型统计文件大小的环形图" option={{
          tooltip: { trigger: 'item', renderMode: 'richText', valueFormatter: (value) => formatBytes(Number(value)) },
          series: [{ type: 'pie', radius: ['46%', '72%'], label: { show: false }, data: byKind }]
        }} />}
        <ul className="analytics-legend">{byKind.map((item) => <li key={item.name}>
          <span aria-hidden="true" style={{ background: item.itemStyle.color }} /><span>{item.name} · {item.count} 个</span><strong>{formatBytes(item.value)}</strong>
        </li>)}</ul>
      </section>
      <section className="analytics-card"><h3>{scopes.length > 8 ? '占用最多的 8 个素材库' : '按项目与公共素材'}</h3>
        {total > 0 && <EChart label="各项目与公共素材文件大小的条形图" option={{
          tooltip: { trigger: 'axis', renderMode: 'richText', valueFormatter: (value) => formatBytes(Number(value)) },
          grid: { left: 116, right: 65, top: 16, bottom: 32 },
          xAxis: { type: 'value', axisLabel: { formatter: (value: number) => formatBytes(value) } },
          yAxis: { type: 'category', inverse: true, data: topScopes.map((scope) => scope.name), axisLabel: { width: 100, overflow: 'truncate' } },
          series: [{ type: 'bar', barMaxWidth: 22, itemStyle: { color: '#098b91' }, data: topScopes.map((scope) => scope.value) }]
        }} />}
        <VirtualList className="analytics-legend analytics-storage-list" items={scopes} getKey={(scope) => scope.id} estimateSize={36}>{(scope) => <div className="analytics-storage-row">
          <span aria-hidden="true" /><span>{scope.name} · {scope.count} 个</span><strong>{formatBytes(scope.value)}</strong>
        </div>}</VirtualList>
      </section>
    </div> : <p className="analytics-card muted">当前项目范围内暂无媒体素材</p>)}
  </section>
}
