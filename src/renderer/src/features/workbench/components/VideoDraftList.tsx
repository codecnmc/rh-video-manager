import { useRef, useState } from 'react'
import { VirtualList } from '@/components/ui/virtual-list'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faArrowUp, faArrowDown, faCopy, faTrash, faCheck, faListCheck } from '@fortawesome/free-solid-svg-icons'
import type { VideoDraft } from '@contracts/video'
import { Button } from '@/components/ui/button'
import { InteractionHint } from '@/components/ui/interaction-hint'
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from '@/components/ui/context-menu'

interface VideoDraftListProps {
  drafts: VideoDraft[]
  activeId?: string
  selectedIds: string[]
  busy: boolean
  editable: boolean
  sortable: boolean
  emptyMessage: string
  onSelect: (id: string) => void
  onToggleSelection: (id: string) => void
  onSelectAll: () => void
  onCopy: (id: string) => void
  onRemove: (draft: VideoDraft) => void
  onReorder: (ids: string[]) => void
}

export function VideoDraftList(props: VideoDraftListProps) {
  const suppressClickUntil = useRef(0)
  const dragging = useRef<{ id: string; ids: string[] } | null>(null)
  const [draggedId, setDraggedId] = useState<string>()
  function finishDrag() {
    dragging.current = null
    setDraggedId(undefined)
    suppressClickUntil.current = Date.now() + 250
  }

  function move(index: number, offset: number) {
    const ids = props.drafts.map((draft) => draft.id)
    const moved = ids.splice(index, 1)[0]
    if (!moved) return
    ids.splice(index + offset, 0, moved)
    props.onReorder(ids)
  }

  return <><InteractionHint label="右键草稿：复制、多选、排序"><p>右键草稿可复制、选择、上下移动或删除。选择后会显示批量移动分组入口；保存修改后可拖动草稿排序，搜索期间不能拖动排序。</p></InteractionHint><VirtualList className="shot-items video-draft-items" items={props.drafts} getKey={(draft) => draft.id} paginate={false} estimateSize={90} activeKey={props.activeId} pinnedKey={draggedId}>
    {(draft, index) => <ContextMenu key={draft.id}>
      <ContextMenuTrigger asChild><div className={`video-draft-row ${props.activeId === draft.id ? 'selected' : ''}`} draggable={props.sortable}
        onDragStart={(event) => {
          if (!props.sortable) { event.preventDefault(); return }
          // 使用业务 ID 和完整分组顺序，虚拟列表卸载行不会改变排序下标。
          dragging.current = { id: draft.id, ids: props.drafts.map((item) => item.id) }
          setDraggedId(draft.id)
          event.dataTransfer.setData('application/x-workbench-draft', draft.id)
          event.dataTransfer.effectAllowed = 'move'
          suppressClickUntil.current = Infinity
        }} onDragEnd={finishDrag} onDragOver={(event) => { if (props.sortable && dragging.current) { event.preventDefault(); event.dataTransfer.dropEffect = 'move' } }}
        onDrop={(event) => {
          const source = dragging.current
          if (!props.sortable || !source) return
          event.preventDefault()
          const ids = props.drafts.map((item) => item.id)
          if (ids.length === source.ids.length && ids.every((id, index) => id === source.ids[index])) {
            const from = ids.indexOf(source.id), to = ids.indexOf(draft.id)
            if (from >= 0 && to >= 0 && from !== to) { ids.splice(from, 1); ids.splice(to, 0, source.id); props.onReorder(ids) }
          }
          finishDrag()
        }}>
        {props.selectedIds.length > 0 && <input type="checkbox" aria-label={`选择草稿：${draft.title}`} checked={props.selectedIds.includes(draft.id)} disabled={props.busy} onChange={() => props.onToggleSelection(draft.id)} />}
        <Button variant="unstyled" className="video-draft-item" aria-pressed={props.activeId === draft.id} disabled={props.busy}
          onClick={() => { if (Date.now() >= suppressClickUntil.current) props.onSelect(draft.id) }}>
          <span className="video-draft-heading"><strong>{draft.title}</strong><span className="video-draft-duration">{draft.duration} 秒</span></span>
          <span className="video-draft-metadata">
            <span>{draft.aspectRatio}</span><span>{draft.resolution}</span>
            <span title="已保存的运行档位">{{ default: 'Lite', plus: 'Plus', ultra: 'Ultra' }[draft.instance]}{draft.instanceMode === 'auto' ? '（自动）' : ''}</span>
          </span>
        </Button>
      </div></ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem disabled={props.busy} onSelect={() => props.onToggleSelection(draft.id)}><FontAwesomeIcon icon={faCheck} />{props.selectedIds.includes(draft.id) ? '取消选择' : '选择草稿'}</ContextMenuItem>
        <ContextMenuItem disabled={props.busy} onSelect={props.onSelectAll}><FontAwesomeIcon icon={faListCheck} />全选草稿</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={!props.editable} onSelect={() => props.onCopy(draft.id)}><FontAwesomeIcon icon={faCopy} />复制草稿</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={!props.sortable || index === 0} onSelect={() => move(index, -1)}><FontAwesomeIcon icon={faArrowUp} />上移</ContextMenuItem>
        <ContextMenuItem disabled={!props.sortable || index === props.drafts.length - 1} onSelect={() => move(index, 1)}><FontAwesomeIcon icon={faArrowDown} />下移</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={props.busy} className="danger" onSelect={() => props.onRemove(draft)}><FontAwesomeIcon icon={faTrash} />删除草稿</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>}
  </VirtualList>{!props.drafts.length && <div className="queue-empty">{props.emptyMessage}</div>}</>
}
