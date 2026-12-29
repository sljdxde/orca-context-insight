import { SEGMENT_META, type ContextFrame, type ContextSegment, type LedgerEntry, type LedgerKind } from './model'

export const CHARS_PER_TOKEN = 4
export const BLOCK_OVERHEAD = 4

export function estimateTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0
  return Math.ceil(chars / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
}

export function estimateToolDefTokens(toolName: string): number {
  return estimateTokens(toolName.length + 2)
}

type GroupState = {
  terminalId: string | null
  agent: string | null
  workspaceId: string | null
  segments: Map<LedgerKind, ContextSegment>
  used: number
  lastFrameAt: number
}

function addToGroup(group: GroupState, entry: LedgerEntry): number {
  const before = group.used
  group.used += entry.tokens
  const meta = SEGMENT_META[entry.kind]
  const existing = group.segments.get(entry.kind)
  if (existing) {
    existing.tokens += entry.tokens
  } else {
    group.segments.set(entry.kind, {
      kind: entry.kind,
      label: meta.label,
      tokens: entry.tokens,
      estimated: entry.estimated
    })
  }
  return group.used - before
}

function segmentsOf(group: GroupState): ContextSegment[] {
  return [...group.segments.values()].sort((a, b) => b.tokens - a.tokens)
}

export function buildFrames(entries: readonly LedgerEntry[]): {
  frames: ContextFrame[]
  current: ContextFrame | null
  used: number
} {
  const groups = new Map<string, GroupState>()
  const ordered = [...entries].sort((a, b) => a.at - b.at)
  const frames: ContextFrame[] = []

  for (const entry of ordered) {
    const key = entry.terminalId ?? 'none'
    let group = groups.get(key)
    if (!group) {
      group = {
        terminalId: entry.terminalId,
        agent: entry.agent,
        workspaceId: entry.workspaceId,
        segments: new Map(),
        used: 0,
        lastFrameAt: 0
      }
      groups.set(key, group)
    }
    if (entry.agent) group.agent = entry.agent
    if (entry.workspaceId) group.workspaceId = entry.workspaceId
    const delta = addToGroup(group, entry)
    if (entry.kind === 'prompt' || entry.kind === 'inject') {
      const frame: ContextFrame = {
        id: entry.id,
        at: entry.at,
        agent: group.agent,
        terminalId: group.terminalId,
        used: group.used,
        delta,
        segments: segmentsOf(group)
      }
      frames.push(frame)
      group.lastFrameAt = entry.at
    }
  }

  const current = frames.length === 0 ? null : frames.reduce((latest, frame) => (frame.at > latest.at ? frame : latest))
  const used = current ? current.used : ordered.reduce((total, entry) => total + entry.tokens, 0)
  return { frames, current, used }
}

export function tallyLedger(entries: readonly LedgerEntry[]): {
  prompts: number
  toolResults: number
  toolDefs: number
  chars: number
} {
  let prompts = 0
  let toolResults = 0
  let toolDefs = 0
  let chars = 0
  for (const entry of entries) {
    if (entry.kind === 'prompt') prompts += 1
    if (entry.kind === 'inject') prompts += 1
    if (entry.kind === 'tool-result') toolResults += 1
    if (entry.kind === 'tool-def') toolDefs += 1
    chars += entry.chars
  }
  return { prompts, toolResults, toolDefs, chars }
}
