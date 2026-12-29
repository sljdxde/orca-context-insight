export type SessionSummary = {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  branch: string | null
  createdAt: number | null
  updatedAt: number
  messageCount: number
  totalTokens: number
  running: boolean
}

export type ContextEventKind = 'prompt' | 'tool' | 'status' | 'launch'

export type ContextEvent = {
  id: string
  at: number
  kind: ContextEventKind
  agent: string | null
  terminalId?: string | null
  workspaceId?: string | null
  sessionId?: string | null
  tool?: string | null
  inputKind?: string | null
  detail: string
}

export type ContextSummary = {
  sessions: number
  running: number
  messages: number
  tokens: number
  prompts: number
  tools: number
}

export type AgentRollup = {
  agent: string
  sessions: number
  running: number
  messages: number
  tokens: number
}

export type ContextSnapshot = {
  sessions: SessionSummary[]
  events: ContextEvent[]
  agents: AgentRollup[]
  summary: ContextSummary
  buckets: DayBucket[]
  toolStats: ToolStat[]
  milestones: Milestone[]
  ledger: ContextLedger
  updatedAt: number
}

export type LedgerKind = 'prompt' | 'inject' | 'tool-result' | 'tool-def'

export type LedgerEntry = {
  id: string
  at: number
  kind: LedgerKind
  agent: string | null
  terminalId: string | null
  workspaceId: string | null
  tool: string | null
  chars: number
  tokens: number
  estimated: boolean
  preview: string
}

export type ContextSegment = {
  kind: LedgerKind
  label: string
  tokens: number
  estimated: boolean
}

export type ContextFrame = {
  id: string
  at: number
  agent: string | null
  terminalId: string | null
  used: number
  delta: number
  segments: ContextSegment[]
}

export type ContextLedger = {
  entries: LedgerEntry[]
  frames: ContextFrame[]
  current: ContextFrame | null
  totals: {
    used: number
    prompts: number
    toolResults: number
    toolDefs: number
    chars: number
  }
}

export const SEGMENT_META: Record<LedgerKind, { label: string; color: string }> = {
  prompt: { label: '用户消息', color: 'var(--lc-c-user)' },
  inject: { label: '注入内容', color: 'var(--lc-c-inject)' },
  'tool-result': { label: '工具结果', color: 'var(--lc-c-tool)' },
  'tool-def': { label: '工具定义', color: 'var(--lc-c-tooldef)' }
}

export type DayBucket = {
  dayKey: string
  sessions: number
  tokens: number | null
  events: number
}

export type ToolStat = {
  tool: string
  calls: number
  inputBytes: number
  lastAt: number
}

export type MilestoneKind = 'prompt' | 'tool' | 'status' | 'launch' | 'failure' | 'cancellation' | 'waiting'

export type Milestone = {
  id: string
  at: number
  kind: MilestoneKind
  agent: string | null
  label: string
  detail: string
}

const MAX_EVENTS = 200
const MAX_LEDGER = 400
const MAX_DETAIL_LENGTH = 240

export function truncate(value: string, maxLength = MAX_DETAIL_LENGTH): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`
}

export function describeJson(value: unknown): string {
  if (value === undefined || value === null) return ''
  try {
    if (typeof value === 'string') return truncate(value.replace(/\s+/g, ' ').trim())
    return truncate(JSON.stringify(value).replace(/\s+/g, ' ').trim())
  } catch {
    return ''
  }
}

function summarize(sessions: readonly SessionSummary[], events: readonly ContextEvent[]): ContextSummary {
  return {
    sessions: sessions.length,
    running: sessions.filter(session => session.running).length,
    messages: sessions.reduce((total, session) => total + session.messageCount, 0),
    tokens: sessions.reduce((total, session) => total + session.totalTokens, 0),
    prompts: events.filter(event => event.kind === 'prompt').length,
    tools: events.filter(event => event.kind === 'tool').length
  }
}

export function rollupAgents(sessions: readonly SessionSummary[]): AgentRollup[] {
  const byAgent = new Map<string, AgentRollup>()
  for (const session of sessions) {
    const agent = session.agent || 'unknown'
    const existing = byAgent.get(agent) ?? { agent, sessions: 0, running: 0, messages: 0, tokens: 0 }
    existing.sessions += 1
    existing.running += session.running ? 1 : 0
    existing.messages += session.messageCount
    existing.tokens += session.totalTokens
    byAgent.set(agent, existing)
  }
  return [...byAgent.values()].sort((a, b) => b.tokens - a.tokens || a.agent.localeCompare(b.agent))
}

export function buildSnapshot(sessions: readonly SessionSummary[], events: readonly ContextEvent[], ledger?: ContextLedger): ContextSnapshot {
  const sortedEvents = [...events].sort((a, b) => b.at - a.at).slice(0, MAX_EVENTS)
  return {
    sessions: [...sessions].sort((a, b) => b.updatedAt - a.updatedAt),
    events: sortedEvents,
    agents: rollupAgents(sessions),
    summary: summarize(sessions, sortedEvents),
    buckets: buildDayBuckets(sessions, sortedEvents),
    toolStats: buildToolStats(sortedEvents),
    milestones: buildMilestones(sortedEvents),
    ledger: ledger ?? { entries: [], frames: [], current: null, totals: { used: 0, prompts: 0, toolResults: 0, toolDefs: 0, chars: 0 } },
    updatedAt: Date.now()
  }
}

export function dayKeyOf(timestamp: number): string {
  const date = new Date(timestamp)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function buildDayBuckets(sessions: readonly SessionSummary[], events: readonly ContextEvent[]): DayBucket[] {
  const byKey = new Map<string, DayBucket>()
  for (let index = 29; index >= 0; index -= 1) {
    const key = dayKeyOf(Date.now() - index * 86400000)
    byKey.set(key, { dayKey: key, sessions: 0, tokens: null, events: 0 })
  }
  const keys = [...byKey.keys()]
  for (const session of sessions) {
    const key = dayKeyOf(session.updatedAt)
    const bucket = byKey.get(key)
    if (bucket) {
      bucket.sessions += 1
      bucket.tokens = (bucket.tokens ?? 0) + session.totalTokens
    }
  }
  for (const event of events) {
    const key = dayKeyOf(event.at)
    const bucket = byKey.get(key)
    if (bucket) bucket.events += 1
  }
  return keys.map(key => byKey.get(key) ?? { dayKey: key, sessions: 0, tokens: null, events: 0 })
}

function buildToolStats(events: readonly ContextEvent[]): ToolStat[] {
  const byTool = new Map<string, ToolStat>()
  for (const event of events) {
    if (event.kind !== 'tool' || !event.tool) continue
    const existing = byTool.get(event.tool) ?? { tool: event.tool, calls: 0, inputBytes: 0, lastAt: 0 }
    existing.calls += 1
    existing.inputBytes += event.detail.length
    existing.lastAt = Math.max(existing.lastAt, event.at)
    byTool.set(event.tool, existing)
  }
  return [...byTool.values()].sort((a, b) => b.calls - a.calls || b.lastAt - a.lastAt).slice(0, 24)
}

function buildMilestones(events: readonly ContextEvent[]): Milestone[] {
  return events.slice(0, 120).map(event => ({
    id: event.id,
    at: event.at,
    kind: event.kind === 'status' && /failure|cancellation/i.test(event.detail) ? 'failure' : event.kind,
    agent: event.agent,
    label: event.kind === 'tool' ? (event.tool ?? 'Tool call') : event.kind,
    detail: event.detail
  }) as Milestone)
}

export function normalizeSession(value: unknown): SessionSummary | null {
  if (typeof value !== 'object' || value === null) return null
  const row = value as Record<string, unknown>
  const sessionId = typeof row.sessionId === 'string' ? row.sessionId : ''
  const agent = typeof row.agent === 'string' ? row.agent : ''
  if (!sessionId || !agent) return null
  const updatedAt = typeof row.updatedAt === 'number' ? row.updatedAt : Date.now()
  return {
    sessionId,
    agent,
    title: typeof row.title === 'string' && row.title.length > 0 ? row.title : 'Untitled session',
    workspaceId: typeof row.workspaceId === 'string' ? row.workspaceId : null,
    branch: typeof row.branch === 'string' ? row.branch : null,
    createdAt: typeof row.createdAt === 'number' ? row.createdAt : null,
    updatedAt,
    messageCount: typeof row.messageCount === 'number' ? Math.max(0, Math.round(row.messageCount)) : 0,
    totalTokens: typeof row.totalTokens === 'number' ? Math.max(0, Math.round(row.totalTokens)) : 0,
    running: row.running === true
  }
}

export function normalizeSessions(value: unknown): SessionSummary[] {
  if (!Array.isArray(value)) return []
  return value.map(normalizeSession).filter((session): session is SessionSummary => session !== null)
}

export function normalizeEvent(value: unknown): ContextEvent | null {
  if (typeof value !== 'object' || value === null) return null
  const row = value as Record<string, unknown>
  const id = typeof row.id === 'string' ? row.id : ''
  const kind = row.kind
  if (!id || (kind !== 'prompt' && kind !== 'tool' && kind !== 'status' && kind !== 'launch')) return null
  return {
    id,
    at: typeof row.at === 'number' ? row.at : Date.now(),
    kind,
    agent: typeof row.agent === 'string' ? row.agent : null,
    terminalId: typeof row.terminalId === 'string' ? row.terminalId : null,
    workspaceId: typeof row.workspaceId === 'string' ? row.workspaceId : null,
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
    tool: typeof row.tool === 'string' ? row.tool : null,
    inputKind: typeof row.inputKind === 'string' ? row.inputKind : null,
    detail: typeof row.detail === 'string' ? row.detail : ''
  }
}

export function normalizeEvents(value: unknown): ContextEvent[] {
  if (!Array.isArray(value)) return []
  return value.map(normalizeEvent).filter((event): event is ContextEvent => event !== null).slice(0, MAX_EVENTS)
}

export function normalizeLedger(value: unknown): LedgerEntry[] {
  if (!Array.isArray(value)) return []
  const entries: LedgerEntry[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const row = item as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id : ''
    const kind = row.kind
    if (!id || (kind !== 'prompt' && kind !== 'inject' && kind !== 'tool-result' && kind !== 'tool-def')) continue
    const chars = typeof row.chars === 'number' && row.chars >= 0 ? Math.round(row.chars) : 0
    entries.push({
      id,
      at: typeof row.at === 'number' ? row.at : Date.now(),
      kind,
      agent: typeof row.agent === 'string' ? row.agent : null,
      terminalId: typeof row.terminalId === 'string' ? row.terminalId : null,
      workspaceId: typeof row.workspaceId === 'string' ? row.workspaceId : null,
      tool: typeof row.tool === 'string' ? row.tool : null,
      chars,
      tokens: typeof row.tokens === 'number' && row.tokens >= 0 ? Math.round(row.tokens) : 0,
      estimated: row.estimated !== false,
      preview: typeof row.preview === 'string' ? row.preview : ''
    })
  }
  return entries.slice(0, MAX_LEDGER)
}
