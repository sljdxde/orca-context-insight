import type { ContextEvent, ContextEventKind, ContextSnapshot } from './model'

declare module 'orca' {
  interface PluginRequests {
    'context.get-current': { output: import('./journal').Current }
    'context.refresh-current': { output: import('./journal').Current }
    'context.get': { output: ContextSnapshot }
    'context.refresh': { output: ContextSnapshot }
    'context.clear-events': { output: ContextSnapshot }
    'context.test-event': {
      input: { kind: ContextEventKind; agent?: string; terminalId?: string; workspaceId?: string; tool?: string; detail?: string }
      output: ContextSnapshot
    }
  }
  interface PluginPanelEvents {
    'context.reload': Record<string, never>
    'context.updated': { snapshot: ContextSnapshot }
    'context.event-added': { event: ContextEvent }
  }
}
