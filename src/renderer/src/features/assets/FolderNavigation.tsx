import { Button } from '@/components/ui/button'
import { useMemo, useState } from 'react'
import { VirtualList } from '@/components/ui/virtual-list'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faChevronRight, faChevronDown, faFolder, faFolderOpen } from '@fortawesome/free-solid-svg-icons'
import type { AssetCategory } from '@contracts/assets'
import { folderPath, isWithinFolder } from './folders'

export function FolderNavigation({ categories, selected, onSelect, dropTarget, busy }: {
  categories: AssetCategory[]; selected: string; onSelect: (id: string) => void
  dropTarget: string | null; busy: boolean
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const children = useMemo(() => {
    const result = new Map<string | null, AssetCategory[]>()
    for (const folder of categories) { const items = result.get(folder.parentId) ?? []; items.push(folder); result.set(folder.parentId, items) }
    return result
  }, [categories])
  const rows = useMemo(() => {
    const result: { id: string; folder: AssetCategory; depth: number }[] = []
    const stack = [...(children.get(null) ?? [])].reverse().map((folder) => ({ folder, depth: 0 }))
    const visited = new Set<string>()
    while (stack.length) {
      const entry = stack.pop()!
      if (visited.has(entry.folder.id)) continue
      visited.add(entry.folder.id)
      result.push({ ...entry, id: entry.folder.id })
      if (!collapsed.has(entry.folder.id)) for (const folder of [...(children.get(entry.folder.id) ?? [])].reverse()) stack.push({ folder, depth: entry.depth + 1 })
    }
    return result
  }, [children, collapsed])
  return <nav className="asset-folder-navigation" aria-label="素材文件夹">
    <Button variant="unstyled" type="button" className={selected === 'all' ? 'active' : ''} onClick={() => onSelect('all')}>全部素材</Button>
    <Button variant="unstyled" type="button" data-folder-id="none" data-drop-active={dropTarget === 'none'} className={selected === 'none' ? 'active' : ''} onClick={() => onSelect('none')}><FontAwesomeIcon icon={faFolderOpen} />根目录</Button>
    <VirtualList items={rows} getKey={(entry) => entry.id} estimateSize={36} gap={0} paginate={false} externalScroll>{({ folder, depth }) => {
      const hasChildren = Boolean(children.get(folder.id)?.length)
      const open = !collapsed.has(folder.id)
      return <div className="asset-folder-row" style={{ paddingLeft: depth * 14 }}>
        <Button variant="unstyled" type="button" className="asset-folder-toggle" aria-label={`${open ? '收起' : '展开'} ${folder.name}`} aria-expanded={hasChildren ? open : undefined}
          disabled={!hasChildren} onClick={() => setCollapsed((current) => {
            const next = new Set(current)
            if (next.has(folder.id)) next.delete(folder.id); else next.add(folder.id)
            return next
          })}><FontAwesomeIcon icon={open ? faChevronDown : faChevronRight} /></Button>
        <Button variant="unstyled" type="button" draggable={!busy} data-draggable-folder={folder.id} data-folder-id={folder.id} data-drop-active={dropTarget === folder.id} className={selected === folder.id ? 'active' : ''} aria-current={selected === folder.id ? 'page' : undefined}
          title={folderPath(categories, folder.id)} onClick={() => onSelect(folder.id)}>
          <FontAwesomeIcon icon={isWithinFolder(categories, selected, folder.id) ? faFolderOpen : faFolder} /><span>{folder.name}</span></Button>
      </div>
    }}</VirtualList>
  </nav>
}
