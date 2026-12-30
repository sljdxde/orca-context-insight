import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export type Reading = {
  at: number
  used: number
  capacity: number | null
  estimated: boolean
  cached: number | null
  durationMs: number | null
  turnState: string | null
  categories: { key: string; label: string; tokens: number }[]
}

export type Chat = {
  id: string
  agent: string
  model: string | null
  title: string
  updated: number
  turns: number
  readings: Reading[]
}

type SqliteModule = {
  DatabaseSync: new (path: string, options: { readOnly: boolean; allowExtension: boolean }) => DatabaseSync
}

export type JournalEnv = {
  platform: NodeJS.Platform
  root: string
  sqlite: SqliteModule | null
}

export function defaultRoot(): string {
  return join(homedir(), 'Library/Application Support/orca')
}

export function resolveSqlite(getModule: () => unknown): SqliteModule | null {
  try {
    return (getModule() as SqliteModule | undefined) ?? null
  } catch {
    return null
  }
}

export function createJournalEnv(
  root = defaultRoot(),
  platform = process.platform,
  sqlite = resolveSqlite(() => process.getBuiltinModule('node:sqlite'))
): JournalEnv {
  return { platform, root, sqlite }
}

export function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function parseCategories(raw: unknown): { key: string; label: string; tokens: number }[] {
  if (typeof raw !== 'string' || !raw.startsWith('[')) return []
  try {
    const arr = JSON.parse(raw)
    const out: { key: string; label: string; tokens: number }[] = []
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const tokens = count(row.tokens) ?? count(row.value) ?? count(row.usedTokens)
      if (!tokens) continue
      const key = typeof row.key === 'string' ? row.key.slice(0, 40) : typeof row.id === 'string' ? row.id.slice(0, 40) : 'other'
      const label = typeof row.label === 'string' && row.label.trim() ? row.label.trim().slice(0, 48) : key
      out.push({ key, label, tokens })
    }
    return out
  } catch {
    return []
  }
}

export function reading(row: Record<string, unknown>): Reading | null {
  const estimated = row.source === 'estimate'
  if (!estimated && row.source !== 'report') return null
  const cacheRead = count(row.cacheRead)
  const parts = estimated ? [row.input, cacheRead ?? 0, row.cacheWrite ?? 0, row.output ?? 0] : [row.used]
  const used = parts.reduce<number>((sum, value) => sum + (count(value) ?? NaN), 0)
  if (count(used) === null || (estimated && used === 0)) return null
  const capacity = count(row.capacity) || count(row.windowSize) || null
  const durationMs = count(row.durationMs)
  const turnState = typeof row.turnState === 'string' ? row.turnState.slice(0, 32) : null
  const cached = estimated && cacheRead !== null ? cacheRead : null
  return { at: count(row.at) ?? 0, used, capacity, estimated, cached, durationMs, turnState, categories: parseCategories(row.categories) }
}

// Only project usage fields from top-level turns in the current journal epoch.
export function queryChats(db: DatabaseSync, selected: string | null = null): Chat[] {
  const chats = new Map<string, Chat>()
  const rows = db.prepare(`
    WITH turns AS (
      SELECT i.session_id, i.ordinal,
        json_extract(i.payload_json,'$.body.contextUsage') AS u,
        json_extract(i.payload_json,'$.body.durationMs') AS durationMs,
        json_extract(i.payload_json,'$.body.state') AS turnState
      FROM journal_items i JOIN journal_chat_state s USING(session_id,epoch)
      WHERE (? IS NULL OR i.session_id=?) AND i.kind='turn' AND i.root=1 AND i.hidden=0 AND i.subagent_row=0
    )
    SELECT r.session_id id, json_extract(record_json,'$.provider') agent,
      json_extract(record_json,'$.options.model') model,
      substr(json_extract(record_json,'$.conversationName'),1,96) title,
      json_extract(record_json,'$.updatedAt') updated, t.ordinal,
      t.durationMs, t.turnState,
      json_extract(u,'$.used.kind') source, json_extract(u,'$.used.capturedAt') at,
      json_extract(u,'$.used.usedTokens') used, json_extract(u,'$.used.windowTokens') capacity,
      json_extract(u,'$.window.tokens') windowSize, json_extract(u,'$.used.usage.inputTokens') input,
      json_extract(u,'$.used.usage.cacheReadInputTokens') cacheRead,
      json_extract(u,'$.used.usage.cacheCreationInputTokens') cacheWrite,
      json_extract(u,'$.used.usage.outputTokens') output,
      json_extract(u,'$.used.categories') categories
    FROM agent_session_records r LEFT JOIN turns t USING(session_id)
    WHERE (? IS NULL OR r.session_id=?)
    ORDER BY r.session_id, t.ordinal
  `).iterate(selected, selected, selected, selected)
  for (const row of rows) {
    if (typeof row.id !== 'string' || typeof row.agent !== 'string') continue
    let chat = chats.get(row.id)
    if (!chat) {
      const model = typeof row.model === 'string' && row.model.trim() ? row.model.trim().slice(0, 80) : null
      chat = {
        id: row.id,
        agent: row.agent,
        model,
        title: typeof row.title === 'string' ? row.title : '',
        updated: count(row.updated) ?? 0,
        turns: 0,
        readings: []
      }
      chats.set(row.id, chat)
    }
    if (row.ordinal !== null) chat.turns++
    const point = reading(row)
    if (point) {
      chat.readings.push(point)
      if (chat.readings.length > 120) chat.readings.shift()
      chat.updated = Math.max(chat.updated, point.at)
    }
  }
  return Array.from(chats.values()).sort((a, b) => b.updated - a.updated)
}

export function withJournal<T>(
  read: (db: DatabaseSync) => T,
  fail: (warning: string) => T,
  env = createJournalEnv()
): T {
  if (env.platform !== 'darwin') return fail('本地会话统计目前仅支持 macOS。')
  if (!env.sqlite) return fail('当前 Orca 运行环境缺少 SQLite 支持。')
  let db: DatabaseSync
  try {
    db = new env.sqlite.DatabaseSync(join(env.root, 'agent-session-domain.db'), {
      readOnly: true,
      allowExtension: false
    })
  } catch {
    return fail('本地会话统计不可用，请检查 Orca 版本及读取权限。')
  }
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
    const result = read(db)
    db.close()
    return result
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : null
    db.close()
    return fail(code === 'ERR_SQLITE_ERROR'
      ? 'Orca 会话库忙或结构不兼容，请刷新重试。'
      : '本地会话统计不可用，请检查 Orca 版本及读取权限。')
  }
}

export type EntryKind = 'user' | 'assistant' | 'system' | 'reasoning' | 'input' | 'output'
export type EntrySize = { kind: EntryKind; at: number; size: number; bytes: boolean; tool?: string; call?: number }
export type BreakdownStats = {
  compactions: number
  clears: number
  subagents: number
  userMessages: number
  assistantReplies: number
  reasoningSteps: number
  toolCalls: number
  reads: number
  writes: number
  commands: number
}
export type Breakdown = { entries: EntrySize[]; boundary: 'clear' | 'compact' | null; stats: BreakdownStats; warning: string }

export function emptyStats(): BreakdownStats {
  return { compactions: 0, clears: 0, subagents: 0, userMessages: 0, assistantReplies: 0, reasoningSteps: 0, toolCalls: 0, reads: 0, writes: 0, commands: 0 }
}

export function classifyTool(name: string): 'read' | 'write' | 'command' | 'other' {
  const lower = name.toLowerCase()
  if (/read|search|list|grep|find|view|get/.test(lower)) return 'read'
  if (/write|edit|patch|create|delete|apply/.test(lower)) return 'write'
  if (/shell|exec|bash|run|command|cmd/.test(lower)) return 'command'
  return 'other'
}

export function queryBreakdown(db: DatabaseSync, id: string): Breakdown {
  // Measure inside SQLite. Never return text, arguments, tool output or binary blobs.
  const rows = db.prepare(`
    SELECT i.kind, i.message_role role, i.context_clear cleared,
      CASE WHEN i.kind='tool-call' THEN json_extract(payload_json,'$.body.name') END tool,
      CASE WHEN i.kind='tool-call' THEN row_number() OVER (PARTITION BY i.kind ORDER BY i.ordinal) END callNumber,
      json_extract(payload_json,'$.observedAt') at,
      CASE WHEN i.kind='status' THEN json_extract(payload_json,'$.body.compaction.tokensAfter') END compact,
      CASE WHEN i.kind='message' THEN (
        SELECT sum(length(json_extract(b.value,'$.text')))
        FROM json_each(i.payload_json,'$.body.blocks') b
        WHERE b.type='object' AND json_type(b.value,'$.text')='text'
      ) END chars,
      CASE WHEN i.kind='tool-call' THEN length(json_extract(payload_json,'$.body.input')) END args,
      CASE WHEN i.kind='tool-call' THEN json_extract(payload_json,'$.body.output.byteLength') END bytes,
      CASE WHEN i.kind='tool-call' AND json_extract(payload_json,'$.body.output.truncated')=0
        THEN length(json_extract(payload_json,'$.body.output.head')) END outputChars
    FROM journal_items i JOIN journal_chat_state s USING(session_id,epoch)
    WHERE i.session_id=? AND i.root=1 AND i.hidden=0 AND i.subagent_row=0
      AND i.kind IN ('message','tool-call','status')
    ORDER BY i.ordinal DESC
  `).iterate(id)
  const entries: EntrySize[] = []
  const stats = emptyStats()
  let boundary: Breakdown['boundary'] = null
  for (const row of rows) {
    if (row.cleared === 1) {
      stats.clears++
      boundary = 'clear'
      break
    }
    if (count(row.compact) !== null) {
      stats.compactions++
      boundary = 'compact'
      break
    }
    const at = count(row.at) ?? 0
    const toolName = row.kind === 'tool-call'
      ? (typeof row.tool === 'string' && row.tool.trim() ? row.tool.trim().slice(0, 160) : '未命名工具')
      : ''
    const metadata = row.kind === 'tool-call'
      ? { tool: toolName, call: Number(row.callNumber) }
      : {}
    const add = (kind: EntryKind, value: unknown, bytes = false) => {
      const size = count(value)
      if (size) entries.push({ kind, at, size, bytes, ...metadata })
    }
    if (row.kind === 'tool-call') {
      stats.toolCalls++
      const bucket = classifyTool(toolName)
      if (bucket === 'read') stats.reads++
      else if (bucket === 'write') stats.writes++
      else if (bucket === 'command') stats.commands++
      if (count(row.outputChars)) add('output', row.outputChars)
      else add('output', row.bytes, true)
      add('input', row.args)
    } else if (row.role === 'user' || row.role === 'assistant' || row.role === 'system' || row.role === 'reasoning') {
      if (row.role === 'user') stats.userMessages++
      else if (row.role === 'assistant') stats.assistantReplies++
      else if (row.role === 'reasoning') stats.reasoningSteps++
      add(row.role, row.chars)
    }
  }
  const subRow = db.prepare(`
    SELECT count(*) c FROM journal_items i JOIN journal_chat_state s USING(session_id,epoch)
    WHERE i.session_id=? AND i.subagent_row=1
  `).get(id) as { c: number }
  stats.subagents = Number(subRow.c)
  return { entries, boundary, stats, warning: '' }
}

export type Focus = { tab: string; id: string }
export type Current = { chat: Chat | null; breakdown: Breakdown | null; warning: string }

export function queryFocus(db: DatabaseSync): Focus | null {
  const row = db.prepare(`
    WITH parts AS (
      SELECT json_extract(part_key,'$[0]') name, json_extract(part_key,'$[1]') workspace, payload
      FROM profile_state_document_parts WHERE domain='workspaceSession'
    ), active AS (
      SELECT json_extract(payload,'$') workspace FROM parts WHERE name='activeWorktreeId'
    )
    SELECT json_extract(t.value,'$.id') tab, json_extract(t.value,'$.entityId') id
    FROM active a
    JOIN parts f ON f.workspace=a.workspace AND f.name='activeGroupIdByWorktree'
    JOIN parts g ON g.workspace=a.workspace AND g.name='tabGroups'
    JOIN parts u ON u.workspace=a.workspace AND u.name='unifiedTabs'
    JOIN json_each(g.payload) grp ON json_extract(grp.value,'$.id')=json_extract(f.payload,'$')
    JOIN json_each(u.payload) t ON json_extract(t.value,'$.id')=json_extract(grp.value,'$.activeTabId')
    WHERE json_extract(t.value,'$.contentType')='agent-session'
  `).all()
  if (row.length !== 1) return null
  const item = row[0]
  if (typeof item.tab !== 'string' || typeof item.id !== 'string') return null
  return { tab: item.tab, id: item.id }
}

export function focus(env = createJournalEnv()): Focus | null {
  if (env.platform !== 'darwin' || !env.sqlite) return null
  let profile: unknown
  try {
    profile = JSON.parse(readFileSync(join(env.root, 'orca-profile-index.json'), 'utf8')).activeProfileId
  } catch {
    return null
  }
  if (typeof profile !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(profile)) return null
  let db: DatabaseSync | undefined
  try {
    db = new env.sqlite.DatabaseSync(join(env.root, 'profiles', profile, 'profile-state.db'), {
      readOnly: true,
      allowExtension: false
    })
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
    return queryFocus(db)
  } finally {
    db?.close()
  }
}

export function unavailable(warning: string): Current {
  return { chat: null, breakdown: null, warning }
}

export function readCurrent(
  env = createJournalEnv(),
  locate: (environment: JournalEnv) => Focus | null = focus
): Current {
  return withJournal<Current>(db => {
    const active = locate(env)
    if (!active) return unavailable('未检测到活动聊天，请在 Orca 主窗口选择一个聊天标签。')
    db.exec('BEGIN')
    const mapping = db.prepare('SELECT session_id FROM agent_session_tabs WHERE tab_id=?').all(active.tab)
    if (mapping.length !== 1 || mapping[0].session_id !== active.id) {
      return unavailable('标签与会话尚未同步，正在等待匹配。')
    }
    const chat = queryChats(db, active.id)[0]
    if (!chat) return unavailable('当前会话尚未写入本地记录。')
    const breakdown = queryBreakdown(db, active.id)
    db.exec('COMMIT')
    const after = locate(env)
    if (after?.id !== active.id || after.tab !== active.tab) return unavailable('正在切换会话…')
    return { chat, breakdown, warning: '' }
  }, unavailable, env)
}
