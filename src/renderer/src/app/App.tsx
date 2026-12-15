import { Workbench } from '@/features/workbench'
import { WindowChrome } from './WindowChrome'
import { ConfirmationHost } from '@/components/ui/confirmation'
import { AssemblyWindow } from '@/features/assembly'
import { WindowCloseConfirmation } from './WindowCloseConfirmation'
import { InitializationWindow } from '@/features/settings'

export function App() {
  const detached = window.location.hash === '#assembly'
  const initializing = window.location.hash === '#initialization'
  return <div className="app-shell"><WindowChrome management={!detached && !initializing} title={initializing ? '羊驼AI影视 · 首次初始化' : detached ? '羊驼AI影视 · 剪辑' : '羊驼AI影视'} />{initializing ? <InitializationWindow /> : detached ? <AssemblyWindow /> : <Workbench />}<ConfirmationHost />{!initializing && <WindowCloseConfirmation />}</div>
}
