import { useCallback, useState } from 'react'
import { voiceWorkflowPurpose } from '@contracts/workflows'
import { SelectField, SelectOption } from '@/components/ui/select-field'
import { confirmAction } from '@/components/ui/confirmation'
import { Button } from '@/components/ui/button'
import { useWorkflows } from './use-workflows'
import { WorkflowWorkspace } from './WorkflowWorkspace'
import { useAccounts } from '@/features/accounts'

export function VoiceWorkflowPage({ purpose, onDirty, onNotice, onBack }: {
  purpose: 'voice-design' | 'voice-clone'; onDirty: (value: boolean) => void; onNotice: (message: string) => void; onBack: () => void
}) {
  const workflows = useWorkflows()
  const accounts = useAccounts()
  const [selected, setSelected] = useState('')
  const [dirty, setDirty] = useState(false)
  const reportDirty = useCallback((value: boolean) => { setDirty(value); onDirty(value) }, [onDirty])
  // 账号停用仅阻止提交，不隐藏已配置的工作流及其历史记录。
  const choices = (workflows.data ?? []).filter((workflow) => workflow.enabled && voiceWorkflowPurpose(workflow) === purpose)
  const active = choices.find((workflow) => workflow.id === selected) ?? choices[0]
  if (!active) return <section className="management-page"><h2>{purpose === 'voice-design' ? '音色设计' : '声音克隆'}</h2><p>{workflows.error?.message || (workflows.isPending ? '正在读取工作流' : '请在工作流中添加或启用对应的声音工作流。')}</p><Button onClick={onBack}>管理工作流</Button></section>
  return <div className="voice-workflow-page">{choices.length > 1 && <div className="voice-workflow-selector"><label htmlFor="voice-workflow-choice">选择账号与工作流</label><SelectField id="voice-workflow-choice" value={active.id} onChange={(event) => {
    const next = event.target.value
    void (async () => { if (dirty && !await confirmAction('放弃当前未提交的输入并切换工作流？')) return; reportDirty(false); setSelected(next) })()
  }}>{choices.map((workflow) => <SelectOption value={workflow.id} key={workflow.id}>{workflow.sourceName ?? accounts.data?.accounts.find((account) => account.id === workflow.accountId)?.name} · {workflow.name}</SelectOption>)}</SelectField></div>}
    <WorkflowWorkspace key={active.id} workflow={active} onDirty={reportDirty} onNotice={onNotice} onBack={onBack} />
  </div>
}
