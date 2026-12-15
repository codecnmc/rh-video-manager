import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import type { WorkbenchView } from '../workbench-store'

const entries = [{ view: 'workflows', label: '工作流' }, { view: 'analytics', label: '统计与分析' },
  { view: 'accounts', label: '账号池' }, { view: 'mcp', label: 'MCP' }, { view: 'skills', label: 'Skill' },
  { view: 'settings', label: '设置' }] as const

export function ManagementMenu({ view, onNavigate }: { view: WorkbenchView; onNavigate: (view: WorkbenchView) => void }) {
  const [host, setHost] = useState<HTMLElement | null>(null)
  useEffect(() => setHost(document.getElementById('window-management-menu')), [])
  return host ? createPortal(<nav aria-label="管理工具">{entries.map((item) => <Button key={item.view} variant="unstyled" data-guide-target={item.view}
    className={view === item.view ? 'active' : ''} onClick={() => onNavigate(item.view)}>{item.label}</Button>)}</nav>, host) : null
}
