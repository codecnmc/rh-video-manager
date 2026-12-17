import { useRef, type PointerEvent } from 'react'

type Drag = { pointerId: number; origin: number; size: number; maximum: number }

// 面板位于分隔条右侧或下方。拖动只合成指示线，松手才让内容重新布局。
export function useResizeGuide(axis: 'x' | 'y', minimum: number,
  measure: (handle: HTMLElement) => { size: number; maximum: number }, commit: (size: number) => void) {
  const drag = useRef<Drag | null>(null)
  function coordinate(event: PointerEvent<HTMLElement>) {
    return axis === 'x' ? event.clientX : event.clientY
  }
  function sizeAt(active: Drag, event: PointerEvent<HTMLElement>) {
    return Math.max(minimum, Math.min(active.maximum, active.size + active.origin - coordinate(event)))
  }
  function clear(event: PointerEvent<HTMLElement>) {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = null
    event.currentTarget.style.removeProperty('transform')
    event.currentTarget.style.removeProperty('z-index')
    event.currentTarget.removeAttribute('data-resizing')
  }
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.button !== 0 || drag.current) return
      event.preventDefault()
      event.stopPropagation()
      const handle = event.currentTarget
      handle.setPointerCapture(event.pointerId)
      drag.current = { pointerId: event.pointerId, origin: coordinate(event), ...measure(handle) }
      handle.dataset.resizing = 'true'
      handle.style.zIndex = '10'
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const active = drag.current
      if (!active || active.pointerId !== event.pointerId) return
      const offset = active.size - sizeAt(active, event)
      event.currentTarget.style.transform = axis === 'x' ? `translateX(${offset}px)` : `translateY(${offset}px)`
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      const active = drag.current
      if (!active || active.pointerId !== event.pointerId) return
      clear(event)
      if (coordinate(event) !== active.origin) commit(sizeAt(active, event))
    },
    onPointerCancel: clear,
    onLostPointerCapture: clear
  }
}
