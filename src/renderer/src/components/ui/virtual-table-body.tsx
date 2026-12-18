import { cloneElement, isValidElement, useCallback, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ListPagination, useListPage } from './virtual-list'
import './virtual-list.css'

// 保留真实表格语义和列宽；只用上下占位行代替屏幕外记录，详情展开时重新测量。
export function VirtualTableBody<T>({ items: source, children, getKey, columns, estimateSize = 88, resetKey = '', paginate = true }: {
  items: readonly T[]; children: (item: T, index: number) => ReactNode; getKey: (item: T) => string
  columns: number; estimateSize?: number; resetKey?: string; paginate?: boolean
}) {
  const paging = useListPage(source, resetKey, paginate)
  const items = paging.rows
  const body = useRef<HTMLTableSectionElement>(null)
  const [scroll, setScroll] = useState<HTMLElement | null>(null)
  const [margin, setMargin] = useState(0)
  useLayoutEffect(() => {
    const element = body.current
    if (!element) return
    let parent = element.parentElement
    while (parent) {
      const style = getComputedStyle(parent)
      if (/(auto|scroll)/.test(style.overflowY) && (parent.scrollHeight > parent.clientHeight + 1 || style.flexGrow !== '0' || style.maxHeight !== 'none')) break
      parent = parent.parentElement
    }
    const target = parent ?? document.documentElement
    setScroll(target)
    const table = element.closest('table')
    const previousLayout = table?.style.tableLayout
    if (table) table.style.tableLayout = 'fixed'
    const measure = () => setMargin(element.getBoundingClientRect().top - target.getBoundingClientRect().top + target.scrollTop - target.clientTop)
    const observer = new ResizeObserver(measure)
    observer.observe(target)
    if (table?.tHead) observer.observe(table.tHead)
    measure()
    return () => { observer.disconnect(); if (table) table.style.tableLayout = previousLayout ?? '' }
  }, [])
  const getItemKey = useCallback((index: number) => getKey(items[index]!), [items, getKey])
  const virtual = useVirtualizer<HTMLElement, HTMLTableRowElement>({ count: items.length, getScrollElement: () => scroll,
    getItemKey, estimateSize: () => estimateSize, overscan: 5, scrollMargin: margin })
  useLayoutEffect(() => {
    if (scroll) scroll.scrollTop = Math.max(0, margin - (body.current?.closest('table')?.tHead?.getBoundingClientRect().height ?? 0))
    body.current?.dispatchEvent(new Event('virtual-list-pagechange', { bubbles: true }))
  }, [resetKey, paging.page, paging.size])
  const rows = virtual.getVirtualItems()
  const before = rows.length ? Math.max(0, rows[0]!.start - margin) : 0
  const after = rows.length ? Math.max(0, virtual.getTotalSize() - (rows.at(-1)!.end - margin)) : virtual.getTotalSize()
  return <><tbody data-slot="table-body" ref={body}>
    {before > 0 && <tr className="virtual-table-spacer" aria-hidden="true"><td colSpan={columns} style={{ height: before }} /></tr>}
    {rows.map((row) => {
      const element = children(items[row.index]!, paging.offset + row.index)
      return isValidElement<ComponentProps<'tr'>>(element) ? cloneElement(element, {
        key: row.key, 'data-index': row.index, ref: (node: HTMLTableRowElement | null) => virtual.measureElement(node)
      } as ComponentProps<'tr'>) : null
    })}
    {after > 0 && <tr className="virtual-table-spacer" aria-hidden="true"><td colSpan={columns} style={{ height: after }} /></tr>}
  </tbody>{paginate && source.length > 50 && <tfoot><tr><td colSpan={columns}><ListPagination {...paging} /></td></tr></tfoot>}</>
}
