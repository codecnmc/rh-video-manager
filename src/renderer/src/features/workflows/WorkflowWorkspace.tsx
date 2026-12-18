import { useCallback, useState } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faArrowLeft, faPen, faRotateRight } from '@fortawesome/free-solid-svg-icons'
import type { Workflow } from '@contracts/workflows'
import type { RestoredWorkflowInput } from './restore-workflow-input'
import { Button } from '@/components/ui/button'
import { confirmAction } from '@/components/ui/confirmation'
import { WorkflowInputs } from './WorkflowInputs'
import { VoiceReferenceHint } from './VoiceReferenceHint'
import { WorkflowApplicationEditor } from './WorkflowApplicationEditor'
import { WorkflowHistory } from './WorkflowHistory'
import { useWorkflowRuns } from './use-workflow-runs'
import { useWorkflows } from './use-workflows'
import { useAccounts } from '@/features/accounts'
import './workflow-inputs.css'

export function WorkflowWorkspace({ workflow, onBack, onDirty, onNotice }: { workflow: Workflow; onBack: () => void; onDirty: (value: boolean) => void; onNotice: (message: string) => void }) {
  const runs = useWorkflowRuns(workflow.id)
  const workflows = useWorkflows()
  const accounts = useAccounts()
  const account = accounts.data?.accounts.find((entry) => entry.id === workflow.accountId)
  const accountNotice = workflow.provider === 'comfyui' ? '' : accounts.isPending ? '正在读取所属账号，暂不可提交。'
    : accounts.error ? '所属账号读取失败，暂不可提交，请到账号池检查后重试。'
      : !account ? '所属账号不存在，请到工作流管理中重新配置账号。'
        : !account.enabled ? `所属账号「${account.name}」已停用，可查看和编辑输入及历史记录；请先到账号池启用该账号，再确认运行。` : ''
  const [dirty, setDirty] = useState(false)
  const [checking, setChecking] = useState(false)
  const [editing, setEditing] = useState(false)
  const [working, setWorking] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [latestRunToken, setLatestRunToken] = useState(0)
  const [replayed, setReplayed] = useState<{ key: number; signature: string; input: RestoredWorkflowInput } | null>(null)
  const reportDirty = useCallback((value: boolean) => { setDirty(value); onDirty(value) }, [onDirty])
  return <section className={`management-page workflow-workspace ${editing ? 'workflow-workspace-editing' : ''}`}><header className="management-toolbar workflow-workspace-toolbar"><div className="workflow-workspace-heading"><Button className="workflow-back-button" variant="outline" onClick={async () => { if (dirty && !await confirmAction('放弃未保存的修改并返回工作流？')) return; onDirty(false); onBack() }}><FontAwesomeIcon icon={faArrowLeft} />返回工作流</Button><div><h2>{workflow.name}</h2><span className="muted">{workflow.kind === 'audio' ? '声音生成 / 克隆' : '图片生成'} · 产物进入公共素材库</span></div></div><div className="button-row">
    {!editing && <Button variant="outline" disabled={checking || !workflow.form} onClick={async () => { if (dirty && !await confirmAction('放弃未提交的输入并编辑应用？')) return; reportDirty(false); setEditing(true) }}><FontAwesomeIcon icon={faPen} />编辑应用</Button>}
    <Button variant="outline" disabled={checking} onClick={async () => { if (dirty && !await confirmAction('重新检测可能更新输入字段，确定继续？')) return; setChecking(true); try { await workflows.inspect(workflow.id) } catch (error) { onNotice(error instanceof Error ? error.message : '检测失败') } finally { setChecking(false) } }}><FontAwesomeIcon icon={faRotateRight} />{checking ? '检测中' : '重新检测'}</Button>
  </div></header>{accountNotice && <p className="field-error" role="alert">{accountNotice}</p>}{workflow.error && <p className="field-error" role="alert">{workflow.error}</p>}
    {editing ? <WorkflowApplicationEditor key={`${workflow.id}-${workflow.checkedAt}-${workflow.application?.updatedAt}`} workflow={workflow} onDirty={reportDirty}
      onCancel={async () => { if (dirty && !await confirmAction('放弃未保存的应用配置？')) return; reportDirty(false); setEditing(false) }}
      onSave={async (fields) => { if (!workflow.checkedAt) throw new Error('请先检测工作流'); await workflows.saveApplication({ id: workflow.id, expectedCheckedAt: workflow.checkedAt, expectedUpdatedAt: workflow.application?.updatedAt ?? null, fields }); setEditing(false) }} />
      : <>{workflow.application?.needsReview && <p className="field-error" role="alert">工作流输入已变化，请进入“编辑应用”复核并保存后运行。</p>}
    <div className="workflow-workspace-columns"><section><h3>运行输入</h3>{workflow.kind === 'audio' && (workflow.form?.fields.some((field) => field.type === 'audio') || /克隆|clone/i.test(workflow.name)) && <VoiceReferenceHint onNotice={onNotice} />}<WorkflowInputs key={`${workflow.id}-${workflow.checkedAt}-${workflow.application?.updatedAt}-${replayed?.key ?? 0}`} workflow={workflow} initial={replayed?.signature === `${workflow.checkedAt}-${workflow.application?.updatedAt}` ? replayed.input : undefined} blocked={restoring || checking} onBusy={setWorking}
      runBlocked={Boolean(accountNotice)} onDirty={reportDirty} onChooseVoice={runs.chooseVoice} onChooseMedia={(key) => runs.chooseMedia(workflow.id, key)} onRun={async (values, instance) => {
        if (accountNotice) throw new Error(accountNotice)
        const accepted = await runs.start(workflow, values, instance)
        if (accepted) setLatestRunToken((value) => value + 1)
        return accepted
      }} /></section><WorkflowHistory workflowId={workflow.id} latestRunToken={latestRunToken} disabled={working || checking || restoring} onSelectRun={async (run) => {
        if (working || checking || restoring) return false
        if (!run.input) { onNotice('这条旧记录未保存入参快照，只能查看结果，无法恢复当时填写的数据'); return true }
        setRestoring(true)
        try {
          if (dirty && !await confirmAction('使用这条历史记录的入参覆盖当前未提交内容？')) return false
          const input = await runs.restoreInput(workflow, run)
          if (input) { setReplayed((current) => ({ key: (current?.key ?? 0) + 1, signature: `${workflow.checkedAt}-${workflow.application?.updatedAt}`, input })); onNotice('已回填历史入参，可修改后重新提交；固定参数使用当前应用配置') }
          return true
        } catch (error) { onNotice(error instanceof Error ? error.message : '历史入参恢复失败'); return false } finally { setRestoring(false) }
      }} onNotice={onNotice} /></div></>}
  </section>
}
