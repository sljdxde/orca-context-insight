import { readCurrent, type Current } from './journal'
import type { OrcaWorkerApi } from 'orca/worker'

export function activate(
  orca: OrcaWorkerApi,
  current: () => Current = readCurrent
): void {
  orca.panels.handle('context.get-current', current)
  orca.panels.handle('context.refresh-current', current)
  orca.commands.register('context-insight.refresh', () => {
    orca.panels.post('context.reload', {})
    return '已请求刷新当前会话'
  })
}

export default function mount(orca: OrcaWorkerApi): void {
  activate(orca)
}
