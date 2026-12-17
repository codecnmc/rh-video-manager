import { useResizeGuide } from '@/shared/lib/use-resize-guide'

export function AssemblyTimelineResize({ height, onResize }: { height: number; onResize: (height: number) => void }) {
  const resize = useResizeGuide('y', 180, handle => ({
    size: handle.nextElementSibling?.clientHeight ?? height,
    maximum: Math.max(180, Math.min(520, (handle.parentElement?.clientHeight ?? 900) - 380))
  }), onResize)
  return <div className="assembly-timeline-resize" role="separator" tabIndex={0} aria-label="调整时间轴高度" aria-orientation="horizontal" aria-valuemin={180} aria-valuemax={520} aria-valuenow={height}
    onKeyDown={(event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      event.preventDefault(); event.stopPropagation()
      const maximum = Math.max(180, Math.min(520, (event.currentTarget.parentElement?.clientHeight ?? 900) - 380))
      onResize(Math.min(maximum, Math.max(180, height + (event.key === 'ArrowUp' ? 20 : -20))))
    }} {...resize} />
}
