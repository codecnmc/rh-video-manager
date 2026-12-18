import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { PreviewEvent, PreviewSnapshot } from '@contracts/preview'
import { desktop, unwrap } from '@/shared/lib/desktop'

export function usePreviews() {
  const client = useQueryClient()
  const query = useQuery({ queryKey: ['previews'], queryFn: async () => unwrap(await desktop().listPreviews()), retry: false, structuralSharing: false })
  useEffect(() => {
    if (!window.workbench) return
    let frame: number | undefined
    const pending = new Map<string, PreviewEvent>()
    function flush() {
      frame = undefined
      const events = [...pending.values()]
      pending.clear()
      let completed = false
      let archived = false
      client.setQueryData<PreviewSnapshot[]>(['previews'], (previous = []) => {
        const updates = new Map<string, PreviewSnapshot>()
        const byId = new Map(previous.map((item) => [item.id, item]))
        for (const event of events) {
          const id = event.type === 'state' ? event.state.id : event.id
          const current = updates.get(id) ?? byId.get(id)
          if (event.type === 'state') {
            completed ||= event.state.connection === 'completed' && current?.connection !== 'completed'
            archived ||= event.state.finalArchive?.status === 'ready' && current?.finalArchive?.assetId !== event.state.finalArchive.assetId
            updates.set(id, { sampling: null, draft: null, final: null, ...current, ...event.state })
          } else if (current) updates.set(id, { ...current, [event.kind]: event.media,
            ...(event.kind === 'final' && current.draft?.source === event.media.source ? { draft: null } : {}) })
        }
        return [...[...updates.values()].filter((item) => !byId.has(item.id)), ...previous.map((item) => updates.get(item.id) ?? item)]
      })
      if (completed) {
        void client.invalidateQueries({ queryKey: ['accounts'] })
        void client.invalidateQueries({ queryKey: ['account-pool-sync'] }, { cancelRefetch: false })
      }
      if (archived) {
        void client.invalidateQueries({ queryKey: ['assets'] })
        void client.invalidateQueries({ queryKey: ['asset-categories'] })
      }
    }
    const unsubscribe = desktop().onPreview((event) => {
      const id = event.type === 'state' ? event.state.id : event.id
      const key = `${id}/${event.type === 'state' ? 'state' : event.kind}`
      // 同一帧只保留各任务最新状态和每类媒体，终态、归档状态仍完整进入缓存。
      pending.delete(key)
      pending.set(key, event)
      frame ??= requestAnimationFrame(flush)
    })
    return () => { unsubscribe(); if (frame !== undefined) cancelAnimationFrame(frame) }
  }, [client])
  async function disconnect(id: string) {
    unwrap(await desktop().disconnectPreview(id))
    client.setQueryData<PreviewSnapshot[]>(['previews'], (previous = []) => previous.filter((item) => item.id !== id))
  }
  return { ...query, disconnect }
}
