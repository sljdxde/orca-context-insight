declare module 'orca' {
  interface PluginRequests {
    'context.get-current': { output: import('./journal').Current }
    'context.refresh-current': { output: import('./journal').Current }
  }
  interface PluginPanelEvents {
    'context.reload': Record<string, never>
  }
}
