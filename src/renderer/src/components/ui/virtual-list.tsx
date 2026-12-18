import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { Button } from './button'
import { SelectField, SelectOption } from './select-field'
import './virtual-list.css'

export function useListPage<T>(items: readonly T[], resetKey = '', enabled = true) {
  const [state, setState] = useState({ key: resetKey, page: 0, size: 100 })
  const pages = enabled ? Math.max(1, Math.ceil(items.length / state.size)) : 1
  const page = Math.min(state.key === resetKey ? state.page : 0, pages - 1)
  const offset = enabled ? page * state.size : 0
  const rows = useMemo(() => enabled ? items.slice(offset, offset + state.size) : items, [items, enabled, offset, state.size])
  return { rows, offset, page, pages, size: state.size, total: items.length,
    setPage: (value: number) => setState({ key: resetKey, page: Math.max(0, Math.min(value, pages - 1)), size: state.size }),
    setSize: (size: number) => setState({ key: resetKey, page: 0, size }) }
}

export function ListPagination({ page, pages, size, total, setPage, setSize, disabled = false }: {
  page: number; pages: number; size: number; total: number; setPage: (page: number) => void; setSize: (size: number) => void; disabled?: boolean
}) {
  if (total <= 50) return null
  return <nav className="list-pagination" aria-label="列表分页"><span>共 {total} 项 · 第 {page + 1} / {pages} 页</span>
    <label>每页<SelectField aria-label="每页条数" value={String(size)} disabled={disabled} onChange={(event) => setSize(Number(event.target.value))}>
      {[50, 100, 200].map((value) => <SelectOption key={value} value={String(value)}>{value}</SelectOption>)}</SelectField></label>
    <Button variant="outline" size="small" disabled={disabled || page === 0} onClick={() => setPage(page - 1)}>上一页</Button>
    <Button variant="outline" size="small" disabled={disabled || page >= pages - 1} onClick={() => setPage(page + 1)}>下一页</Button>
  </nav>
}

export function VirtualList<T>({ items, children, getKey, className = '', estimateSize = 88, minItemWidth, gap = 8,
  paginate = true, resetKey = '', pinnedKey, activeKey, disabled = false, externalScroll = true }: {
  items: readonly T[]; children: (item: T, index: number) => ReactNode; getKey: (item: T) => string
  className?: string; estimateSize?: number; minItemWidth?: number | undefined; gap?: number; paginate?: boolean; resetKey?: string
  pinnedKey?: string | undefined; activeKey?: string | undefined; disabled?: boolean; externalScroll?: boolean
}) {
  const paging = useListPage(items, resetKey, paginate)
  const viewport = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [external, setExternal] = useState<HTMLElement | null>(null)
  const [margin, setMargin] = useState(0)
  useLayoutEffect(() => {
    const element = viewport.current
    if (!element) return
    const observer = new ResizeObserver(() => setWidth(element.clientWidth))
    observer.observe(element)
    setWidth(element.clientWidth)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (!externalScroll || !viewport.current) return
    const element = viewport.current
    let parent = element.parentElement
    while (parent) {
      const style = getComputedStyle(parent)
      if (/(auto|scroll)/.test(style.overflowY) && (parent.scrollHeight > parent.clientHeight + 1 || style.flexGrow !== '0' || style.maxHeight !== 'none')) break
      parent = parent.parentElement
    }
    const target = parent ?? document.documentElement
    setExternal(target)
    const measure = () => setMargin(element.getBoundingClientRect().top - target.getBoundingClientRect().top + target.scrollTop - target.clientTop)
    const observer = new ResizeObserver(measure)
    observer.observe(target)
    if (element.parentElement) observer.observe(element.parentElement)
    measure()
    return () => observer.disconnect()
  }, [externalScroll])
  const columns = minItemWidth ? Math.max(1, Math.floor((width + gap) / (minItemWidth + gap))) : 1
  const count = Math.ceil(paging.rows.length / columns)
  const activeIndex = activeKey ? items.findIndex((item) => getKey(item) === activeKey) : -1
  const pinnedIndex = pinnedKey ? paging.rows.findIndex((item) => getKey(item) === pinnedKey) : -1
  const getItemKey = useCallback((index: number) => getKey(paging.rows[index * columns]!), [paging.rows, columns, getKey])
  const virtual = useVirtualizer({ count, getScrollElement: () => externalScroll ? external : viewport.current, estimateSize: () => estimateSize + gap,
    scrollMargin: externalScroll ? margin : 0,
    getItemKey, overscan: 5,
    rangeExtractor: (range) => pinnedIndex < 0 ? defaultRangeExtractor(range)
      : [...new Set([...defaultRangeExtractor(range), Math.floor(pinnedIndex / columns)])].sort((a, b) => a - b) })
  useLayoutEffect(() => { virtual.measure() }, [virtual, columns])
  useLayoutEffect(() => {
    if (!activeKey || !paginate) return
    if (activeIndex >= 0 && Math.floor(activeIndex / paging.size) !== paging.page) paging.setPage(Math.floor(activeIndex / paging.size))
  }, [activeKey, activeIndex, paging.size])
  useLayoutEffect(() => {
    if (externalScroll) { if (external) external.scrollTop = Math.max(0, margin) }
    else if (viewport.current) viewport.current.scrollTop = 0
    viewport.current?.dispatchEvent(new Event('virtual-list-pagechange', { bubbles: true }))
  }, [resetKey, paging.page, paging.size])
  useLayoutEffect(() => {
    if (!activeKey) return
    const index = paging.rows.findIndex((item) => getKey(item) === activeKey)
    if (index >= 0) virtual.scrollToIndex(Math.floor(index / columns), { align: 'auto' })
  }, [activeKey, columns, virtual, paging.page, paging.rows.length, resetKey, external])
  return <div className={`virtual-list ${className}`}><div className="virtual-list-viewport" ref={viewport}
    style={{ height: externalScroll ? virtual.getTotalSize() : Math.min(560, Math.max(0, virtual.getTotalSize())),
      overflow: externalScroll ? 'visible' : undefined, maxHeight: externalScroll ? 'none' : undefined, flexShrink: externalScroll ? 0 : 1 }}>
    <div className="virtual-list-space" style={{ height: virtual.getTotalSize() }}>
      {virtual.getVirtualItems().map((row) => <div key={row.key} data-index={row.index} ref={virtual.measureElement}
        className="virtual-list-row" style={{ transform: `translateY(${row.start - (externalScroll ? margin : 0)}px)`, paddingBottom: gap,
          display: minItemWidth ? 'grid' : 'flow-root', gridTemplateColumns: minItemWidth ? `repeat(${columns}, minmax(0, 1fr))` : undefined, columnGap: gap }}>
        {paging.rows.slice(row.index * columns, (row.index + 1) * columns).map((item, index) =>
          <div key={getKey(item)} className="virtual-list-cell">{children(item, paging.offset + row.index * columns + index)}</div>)}
      </div>)}
    </div>
  </div>{paginate && <ListPagination {...paging} disabled={disabled} />}</div>
}
