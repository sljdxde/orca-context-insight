import { readCurrent } from './journal'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildSnapshot,
  describeJson,
  normalizeLedger,
  normalizeEvents,
  normalizeSessions,
  truncate,
  type ContextEvent,
  type ContextEventKind,
  type ContextLedger,
  type ContextSnapshot,
  type LedgerEntry,
  type SessionSummary
} from './model'
import { buildFrames, estimateTokens, estimateToolDefTokens, tallyLedger } from './ledger'

const EVENTS_KEY = 'dsh-context.events.v1'
const LEDGER_KEY = 'dsh-context.ledger.v1'
const MAX_EVENTS = 200
const MAX_LEDGER = 400
const MAX_OUTPUT_CHARS = 200000
const MAX_PREVIEW = 200

function previewOf(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_PREVIEW)
}

function measureOutput(output: unknown): number {
  if (output === undefined || output === null) return 0
  if (typeof output === 'string') return Math.min(output.length, MAX_OUTPUT_CHARS)
  try {
    return Math.min(JSON.stringify(output)?.length ?? 0, MAX_OUTPUT_CHARS)
  } catch {
    return 0
  }
}

function newId(): string {
  return crypto.randomUUID()
}

function postSnapshot(orca: OrcaWorkerApi, snapshot: ContextSnapshot): void {
  orca.panels.post('context.updated', { snapshot })
}

function postEvent(orca: OrcaWorkerApi, event: ContextEvent): void {
  orca.panels.post('context.event-added', { event })
}

async function readEvents(orca: OrcaWorkerApi): Promise<ContextEvent[]> {
  const stored = await orca.storage.get(EVENTS_KEY)
  return normalizeEvents(stored)
}

async function writeEvents(orca: OrcaWorkerApi, events: readonly ContextEvent[]): Promise<ContextEvent[]> {
  const next = [...events].sort((a, b) => b.at - a.at).slice(0, MAX_EVENTS)
  await orca.storage.set(EVENTS_KEY, next)
  return next
}

async function addEvent(orca: OrcaWorkerApi, input: Omit<ContextEvent, 'id'>): Promise<ContextEvent | null> {
  const events = await readEvents(orca)
  const duplicate = events.find(event =>
    event.kind === input.kind &&
    event.agent === input.agent &&
    event.terminalId === input.terminalId &&
    event.tool === input.tool &&
    event.detail === input.detail &&
    Math.abs(event.at - input.at) < 1500
  )
  if (duplicate) return duplicate
  const event: ContextEvent = { id: newId(), ...input }
  await writeEvents(orca, [event, ...events])
  postEvent(orca, event)
  return event
}

async function listSessions(orca: OrcaWorkerApi): Promise<SessionSummary[]> {
  if (!orca.host.has('agent.listSessions')) return []
  try {
    const response = await orca.host.call('agent.listSessions', { limit: 200 })
    return normalizeSessions(response.sessions)
  } catch {
    return []
  }
}

async function readLedger(orca: OrcaWorkerApi): Promise<LedgerEntry[]> {
  const stored = await orca.storage.get(LEDGER_KEY)
  return normalizeLedger(stored)
}

async function writeLedger(orca: OrcaWorkerApi, entries: readonly LedgerEntry[]): Promise<LedgerEntry[]> {
  const next = [...entries].sort((a, b) => b.at - a.at).slice(0, MAX_LEDGER)
  await orca.storage.set(LEDGER_KEY, next)
  return next
}

async function appendLedger(orca: OrcaWorkerApi, entry: Omit<LedgerEntry, 'id'>): Promise<void> {
  const entries = await readLedger(orca)
  const next = [{ id: newId(), ...entry }, ...entries]
  await writeLedger(orca, next)
  orca.log(`[dsh-context] ${entry.kind} +${entry.tokens} token (${entry.chars} chars)${entry.tool ? ' tool=' + entry.tool : ''}`)
}

async function ledgerSnapshot(orca: OrcaWorkerApi): Promise<ContextLedger> {
  const entries = await readLedger(orca)
  const { frames, current, used } = buildFrames(entries)
  return {
    entries: [...entries].sort((a, b) => b.at - a.at),
    frames: frames.sort((a, b) => a.at - b.at),
    current,
    totals: { used, ...tallyLedger(entries) }
  }
}

async function refresh(orca: OrcaWorkerApi): Promise<ContextSnapshot> {
  const [sessions, events, ledger] = await Promise.all([
    listSessions(orca),
    readEvents(orca),
    ledgerSnapshot(orca)
  ])
  const snapshot = buildSnapshot(sessions, events, ledger)
  postSnapshot(orca, snapshot)
  return snapshot
}

async function currentSnapshot(orca: OrcaWorkerApi): Promise<ContextSnapshot> {
  const [sessions, events, ledger] = await Promise.all([
    listSessions(orca),
    readEvents(orca),
    ledgerSnapshot(orca)
  ])
  return buildSnapshot(sessions, events, ledger)
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('context.get-current', () => readCurrent())
  orca.panels.handle('context.refresh-current', () => readCurrent())
  orca.panels.handle('context.get', () => currentSnapshot(orca))
  orca.panels.handle('context.refresh', () => refresh(orca))
  orca.panels.handle('context.clear-events', async () => {
    await writeEvents(orca, [])
    return refresh(orca)
  })
  orca.panels.handle('context.test-event', async input => {
    const kind: ContextEventKind = input?.kind === 'prompt' || input?.kind === 'tool' || input?.kind === 'launch' ? input.kind : 'status'
    await addEvent(orca, {
      at: Date.now(),
      kind,
      agent: typeof input?.agent === 'string' && input.agent.length > 0 ? input.agent : null,
      terminalId: typeof input?.terminalId === 'string' ? input.terminalId : null,
      workspaceId: typeof input?.workspaceId === 'string' ? input.workspaceId : null,
      tool: typeof input?.tool === 'string' ? input.tool : null,
      inputKind: null,
      detail: truncate(typeof input?.detail === 'string' && input.detail.length > 0 ? input.detail : 'Test context event')
    })
    return refresh(orca)
  })

  orca.events.on('agent.status.changed', payload => {
    void addEvent(orca, {
      at: payload.receivedAt,
      kind: 'status',
      agent: payload.title ?? null,
      terminalId: payload.terminalId ?? null,
      workspaceId: payload.workspaceId ?? null,
      sessionId: payload.sessionId ?? null,
      tool: null,
      inputKind: null,
      detail: `${payload.state}${payload.mainAgent?.outcome ? ` (${payload.mainAgent.outcome})` : ''}`
    }).catch(() => orca.log('[context-insight] Cannot store terminal status'))
  })

  orca.hooks.on('agent.prompt.before', async event => {
    const kind = event.inputKind === 'driving' ? 'prompt' : 'inject'
    await appendLedger(orca, {
      at: Date.now(),
      kind,
      agent: event.agent,
      terminalId: event.terminalId,
      workspaceId: null,
      tool: null,
      chars: event.prompt.length,
      tokens: estimateTokens(event.prompt.length),
      estimated: true,
      preview: previewOf(event.prompt)
    })
    await addEvent(orca, {
      at: Date.now(),
      kind: 'prompt',
      agent: event.agent,
      terminalId: event.terminalId,
      workspaceId: null,
      tool: null,
      inputKind: event.inputKind,
      detail: truncate(event.prompt)
    })
    return undefined
  })

  orca.hooks.on('agent.tool.before', async event => {
    const ledger = await readLedger(orca)
    const known = ledger.some(entry =>
      entry.kind === 'tool-def' && entry.tool === event.tool && entry.terminalId === (event.terminalId ?? null)
    )
    if (!known) {
      await appendLedger(orca, {
        at: Date.now(),
        kind: 'tool-def',
        agent: event.agent,
        terminalId: event.terminalId ?? null,
        workspaceId: event.workspaceId,
        tool: event.tool,
        chars: event.tool.length + 2,
        tokens: estimateToolDefTokens(event.tool),
        estimated: true,
        preview: event.tool
      })
    }
    await addEvent(orca, {
      at: Date.now(),
      kind: 'tool',
      agent: event.agent,
      terminalId: event.terminalId ?? null,
      workspaceId: event.workspaceId,
      tool: event.tool,
      inputKind: null,
      detail: describeJson(event.input)
    })
    return undefined
  })

  orca.hooks.on('agent.tool.after', async event => {
    const chars = measureOutput(event.output)
    if (chars <= 0) return undefined
    const text = typeof event.output === 'string'
      ? event.output
      : (() => { try { return JSON.stringify(event.output) ?? '' } catch { return '' } })()
    await appendLedger(orca, {
      at: Date.now(),
      kind: 'tool-result',
      agent: event.agent,
      terminalId: event.terminalId ?? null,
      workspaceId: event.workspaceId,
      tool: event.tool,
      chars,
      tokens: estimateTokens(chars),
      estimated: true,
      preview: previewOf(text)
    })
    return undefined
  })

  orca.commands.register('context-insight.refresh', () => {
    orca.panels.post('context.reload', {})
    return '已请求刷新当前会话'
  })
}
