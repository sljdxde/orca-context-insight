import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as journal from './journal'
import { assert, mountWorker, test } from 'orca/testing'
import * as main from './worker'

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'context-insight-'))
}

function memoryDb(): DatabaseSync {
  return new DatabaseSync(':memory:')
}

function partsDb(rows: Array<[string[], unknown]>): DatabaseSync {
  const db = memoryDb()
  db.exec('CREATE TABLE profile_state_document_parts(domain,part_key,payload)')
  const insert = db.prepare(
    "INSERT INTO profile_state_document_parts VALUES ('workspaceSession',?,?)"
  )
  for (const [key, value] of rows) insert.run(JSON.stringify(key), JSON.stringify(value))
  return db
}

function writeProfile(root: string, id: unknown, rows: Array<[string[], unknown]> = []): void {
  writeFileSync(join(root, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: id }))
  const dir = join(root, 'profiles', String(id))
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'profile-state.db'))
  try {
    db.exec('CREATE TABLE profile_state_document_parts(domain,part_key,payload)')
    const insert = db.prepare(
      "INSERT INTO profile_state_document_parts VALUES ('workspaceSession',?,?)"
    )
    for (const [key, value] of rows) insert.run(JSON.stringify(key), JSON.stringify(value))
  } finally {
    db.close()
  }
}

function workspaceRows(tab = 't1', id = 'a'): Array<[string[], unknown]> {
  return [
    [['activeWorktreeId'], 'ws'],
    [['activeGroupIdByWorktree', 'ws'], 'group-1'],
    [['tabGroups', 'ws'], [{ id: 'group-1', activeTabId: tab }]],
    [['unifiedTabs', 'ws'], [{ id: tab, entityId: id, contentType: 'agent-session' }]]
  ]
}

function createJournalDb(path: string, args: {
  records?: Array<[string, object]>
  turns?: Array<{ id: string; ordinal: number; usage?: object }>
  mappings?: Array<[string, string]>
}): void {
  rmSync(path, { force: true })
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      CREATE TABLE agent_session_records(session_id,record_json);
      CREATE TABLE journal_chat_state(session_id,epoch);
      CREATE TABLE journal_items(session_id,epoch,ordinal,kind,root,hidden,subagent_row,payload_json,message_role,context_clear);
      CREATE TABLE agent_session_tabs(tab_id,session_id);
    `)
    const record = db.prepare('INSERT INTO agent_session_records VALUES (?,?)')
    for (const [id, value] of args.records ?? []) record.run(id, JSON.stringify(value))
    const state = db.prepare('INSERT INTO journal_chat_state VALUES (?,2)')
    for (const id of new Set((args.records ?? []).map(([id]) => id))) state.run(id)
    const insert = db.prepare(
      "INSERT INTO journal_items VALUES (?,'2',?,'turn',1,0,0,?,'',0)"
    )
    for (const turn of args.turns ?? []) {
      insert.run(turn.id, turn.ordinal, JSON.stringify({
        body: {
          contextUsage: {
            used: turn.usage ?? {
              kind: 'report',
              capturedAt: turn.ordinal,
              usedTokens: turn.ordinal
            },
            window: { tokens: 1000 }
          }
        }
      }))
    }
    const mapping = db.prepare('INSERT INTO agent_session_tabs VALUES (?,?)')
    for (const [tab, id] of args.mappings ?? []) mapping.run(tab, id)
  } finally {
    db.close()
  }
}

function currentEnv(root: string, platform: NodeJS.Platform = 'darwin'): journal.JournalEnv {
  return {
    platform,
    root,
    sqlite: { DatabaseSync }
  }
}

test('counts only valid non-negative safe integers', () => {
  assert.equal(journal.count(0), 0)
  assert.equal(journal.count(42), 42)
  assert.equal(journal.count(-1), null)
  assert.equal(journal.count(1.5), null)
  assert.equal(journal.count(Number.MAX_SAFE_INTEGER + 1), null)
  assert.equal(journal.count('42'), null)
})

test('parses model categories defensively', () => {
  assert.deepEqual(journal.parseCategories(null), [])
  assert.deepEqual(journal.parseCategories('not-json'), [])
  assert.deepEqual(journal.parseCategories('[broken'), [])
  assert.deepEqual(journal.parseCategories(JSON.stringify([
    null,
    'bad',
    { tokens: 1, key: 'k'.repeat(50), label: ' 工具结果 ' },
    { value: 2, id: 'input', label: '' },
    { usedTokens: 3 },
    { tokens: 0, key: 'ignored' }
  ])), [
    { key: 'k'.repeat(40), label: '工具结果', tokens: 1 },
    { key: 'input', label: 'input', tokens: 2 },
    { key: 'other', label: 'other', tokens: 3 }
  ])
})

test('normalizes reported and estimated readings', () => {
  assert.equal(journal.reading({ source: 'unknown' }), null)
  assert.equal(journal.reading({ source: 'estimate', input: 0 }), null)
  assert.equal(journal.reading({ source: 'estimate', input: 'bad' }), null)
  assert.equal(journal.reading({ source: 'report' }), null)
  assert.deepEqual(journal.reading({
    source: 'estimate',
    input: 5,
    cacheRead: 2,
    cacheWrite: 3,
    output: 4,
    windowSize: 100,
    at: 10,
    durationMs: 25,
    turnState: 'finished-with-a-very-long-state-name',
    categories: '[{"key":"tools","tokens":9}]'
  }), {
    at: 10,
    used: 14,
    capacity: 100,
    estimated: true,
    cached: 2,
    durationMs: 25,
    turnState: 'finished-with-a-very-long-state-',
    categories: [{ key: 'tools', label: 'tools', tokens: 9 }]
  })
  assert.deepEqual(journal.reading({
    source: 'report',
    used: 9,
    capacity: 0,
    windowSize: 50,
    cacheRead: 2
  }), {
    at: 0,
    used: 9,
    capacity: 50,
    estimated: false,
    cached: null,
    durationMs: null,
    turnState: null,
    categories: []
  })
})

test('resolves sqlite support and builds the journal environment', () => {
  const sqlite = { DatabaseSync }
  assert.equal(journal.resolveSqlite(() => sqlite), sqlite)
  assert.equal(journal.resolveSqlite(() => undefined), null)
  assert.equal(journal.resolveSqlite(() => { throw new Error('missing') }), null)
  const env = journal.createJournalEnv('/tmp/root', 'darwin', sqlite)
  assert.deepEqual(env, { platform: 'darwin', root: '/tmp/root', sqlite })
  assert.ok(journal.createJournalEnv().sqlite)
  assert.ok(journal.defaultRoot().endsWith('Library/Application Support/orca'))
})

test('reads top-level turns from the current epoch without exposing bodies', () => {
  const db = memoryDb()
  try {
    db.exec(`
      CREATE TABLE agent_session_records(session_id,record_json);
      CREATE TABLE journal_chat_state(session_id,epoch);
      CREATE TABLE journal_items(session_id,epoch,ordinal,kind,root,hidden,subagent_row,payload_json);
      INSERT INTO journal_chat_state VALUES ('a',2), ('b',2), ('y',2), ('x',2);
      INSERT INTO agent_session_records VALUES
        ('a','{"provider":"codex","options":{"model":"  model-with-spaces  "},"conversationName":"same","updatedAt":5}'),
        ('b','{"provider":"antigravity","conversationName":"same"}'),
        ('y','{"provider":"codex"}'),
        ('x','{"provider":123}'),
        (null,'{"provider":"codex"}');
    `)
    const add = (id: string | null, ordinal: number, usage: object, epoch = 2, hidden = 0, child = 0) =>
      db.prepare("INSERT INTO journal_items VALUES (?,?,?,'turn',1,?,?,?)").run(id, epoch, ordinal, hidden, child,
        JSON.stringify({
          body: {
            privateText: 'not-for-panel',
            contextUsage: { used: usage, window: { tokens: 1000 } }
          }
        }))
    const report = { kind: 'report', usedTokens: 130900, windowTokens: 950000, capturedAt: 20 }
    add('a', 2, report)
    add('a', 1, { ...report, usedTokens: 200000 })
    add('a', 3, report, 1)
    add('a', 4, report, 2, 1)
    add('a', 5, report, 2, 0, 1)
    add('b', 1, {
      kind: 'estimate',
      usage: { inputTokens: 12, cacheReadInputTokens: 10, cacheCreationInputTokens: 3, outputTokens: 5 }
    })
    const chats = journal.queryChats(db)
    assert.equal(chats.length, 3)
    assert.equal(chats[0]?.agent, 'codex')
    assert.equal(chats.find(chat => chat.id === 'a')?.turns, 2)
    assert.deepEqual(chats.find(chat => chat.id === 'a')?.readings.at(-1), {
      at: 20,
      used: 130900,
      capacity: 950000,
      estimated: false,
      cached: null,
      durationMs: null,
      turnState: null,
      categories: []
    })
    assert.deepEqual(chats.find(chat => chat.id === 'b')?.readings, [{
      at: 0,
      used: 30,
      capacity: 1000,
      estimated: true,
      cached: 10,
      durationMs: null,
      turnState: null,
      categories: []
    }])
    assert.deepEqual(journal.queryChats(db, 'y').map(chat => chat.id), ['y'])
    assert.equal(JSON.stringify(chats).includes('not-for-panel'), false)
  } finally {
    db.close()
  }
})

test('caps reading history at 120 points', () => {
  const db = memoryDb()
  try {
    db.exec(`
      CREATE TABLE agent_session_records(session_id,record_json);
      CREATE TABLE journal_chat_state(session_id,epoch);
      CREATE TABLE journal_items(session_id,epoch,ordinal,kind,root,hidden,subagent_row,payload_json);
      INSERT INTO journal_chat_state VALUES ('a',2);
      INSERT INTO agent_session_records VALUES ('a','{"provider":"codex"}');
    `)
    const insert = db.prepare("INSERT INTO journal_items VALUES ('a',2,?,'turn',1,0,0,?)")
    for (let ordinal = 1; ordinal <= 121; ordinal++) {
      insert.run(ordinal, JSON.stringify({
        body: {
          contextUsage: {
            used: { kind: 'report', capturedAt: ordinal, usedTokens: ordinal }
          }
        }
      }))
    }
    const chat = journal.queryChats(db)[0]
    assert.equal(chat?.turns, 121)
    assert.equal(chat?.readings.length, 120)
    assert.equal(chat?.readings[0]?.at, 2)
    assert.equal(chat?.updated, 121)
  } finally {
    db.close()
  }
})

test('classifies tool names into read, write, command and other', () => {
  assert.equal(journal.classifyTool('read_file'), 'read')
  assert.equal(journal.classifyTool('apply_patch'), 'write')
  assert.equal(journal.classifyTool('shell'), 'command')
  assert.equal(journal.classifyTool('browser'), 'other')
})

test('counts visible records after compaction and keeps tool payloads private', () => {
  const db = memoryDb()
  try {
    db.exec(`
      CREATE TABLE journal_chat_state(session_id,epoch);
      CREATE TABLE journal_items(session_id,epoch,ordinal,kind,root,hidden,subagent_row,payload_json,message_role,context_clear);
      INSERT INTO journal_chat_state VALUES ('main',2), ('compact',2), ('clear',2), ('empty',2);
    `)
    function add(
      id: string,
      ordinal: number,
      kind: string,
      body: object,
      role = '',
      hidden = 0,
      child = 0,
      cleared = 0,
      at: number | null = ordinal
    ) {
      db.prepare("INSERT INTO journal_items VALUES (?,2,?,?,1,?,?,?,?,?)").run(
        id, ordinal, kind, hidden, child, JSON.stringify({ observedAt: at, body }), role, cleared
      )
    }
    add('main', 1, 'message', { blocks: [{ text: 'ab' }] }, 'user')
    add('main', 2, 'message', { blocks: [{ text: 'abc' }] }, 'assistant')
    add('main', 3, 'message', { blocks: [{ text: 'abcd' }] }, 'reasoning')
    add('main', 4, 'message', { blocks: [{ text: 'abcde' }] }, 'system')
    add('main', 5, 'message', { blocks: [{ text: 'ignored' }] }, 'tool')
    add('main', 6, 'tool-call', {
      name: 'read_file',
      input: { x: 1 },
      output: { truncated: true, byteLength: 900, head: 'private' }
    }, '', 0, 0, 0, null)
    add('main', 7, 'tool-call', {
      name: 'write_file',
      input: {},
      output: { truncated: false, byteLength: 900, head: 'abc' }
    })
    add('main', 8, 'tool-call', {
      name: 'shell',
      input: { cmd: 'ls' },
      output: { truncated: true, byteLength: 12 }
    })
    add('main', 9, 'tool-call', {
      name: 'git',
      input: {},
      output: { truncated: true, byteLength: 10 }
    })
    add('main', 10, 'tool-call', {
      name: '',
      input: {},
      output: { truncated: true, byteLength: 0 }
    })
    add('main', 11, 'tool-call', { name: 'read_file', input: {}, output: {} }, '', 0, 1)
    add('main', 12, 'message', { blocks: [{ text: 'hidden' }] }, 'user', 1)
    add('compact', 1, 'message', { blocks: [{ text: 'before' }] }, 'user')
    add('compact', 3, 'status', { compaction: { tokensAfter: 300 } })
    add('clear', 1, 'message', { blocks: [{ text: 'before' }] }, 'user')
    add('clear', 2, 'message', { blocks: [{ text: 'after' }] }, 'user', 0, 0, 1)

    const result = journal.queryBreakdown(db, 'main')
    assert.equal(result.boundary, null)
    assert.deepEqual(result.stats, {
      compactions: 0,
      clears: 0,
      subagents: 1,
      userMessages: 1,
      assistantReplies: 1,
      reasoningSteps: 1,
      toolCalls: 5,
      reads: 1,
      writes: 1,
      commands: 1
    })
    assert.equal(result.entries.length, 13)
    assert.deepEqual(result.entries.find(entry => entry.tool === 'read_file'), {
      kind: 'output',
      at: 0,
      size: 900,
      bytes: true,
      tool: 'read_file',
      call: 1
    })
    assert.equal(result.entries.some(entry => JSON.stringify(entry).includes('private')), false)
    assert.deepEqual(journal.queryBreakdown(db, 'compact').stats.compactions, 1)
    assert.equal(journal.queryBreakdown(db, 'compact').boundary, 'compact')
    assert.deepEqual(journal.queryBreakdown(db, 'compact').entries, [])
    assert.equal(journal.queryBreakdown(db, 'clear').stats.clears, 1)
    assert.equal(journal.queryBreakdown(db, 'clear').boundary, 'clear')
    assert.equal(journal.queryBreakdown(db, 'empty').stats.subagents, 0)
    assert.equal(journal.queryBreakdown(db, "main' OR 1=1").entries.length, 0)
  } finally {
    db.close()
  }
})

test('follows the active group and rejects ambiguous or invalid focus', () => {
  const valid = partsDb(workspaceRows())
  try {
    assert.deepEqual(journal.queryFocus(valid), { tab: 't1', id: 'a' })
  } finally {
    valid.close()
  }
  const empty = partsDb([])
  try {
    assert.equal(journal.queryFocus(empty), null)
  } finally {
    empty.close()
  }
  const ambiguous = partsDb([
    ...workspaceRows('t1', 'a'),
    [['activeWorktreeId'], 'ws2'],
    [['activeGroupIdByWorktree', 'ws2'], 'group-2'],
    [['tabGroups', 'ws2'], [{ id: 'group-2', activeTabId: 't2' }]],
    [['unifiedTabs', 'ws2'], [{ id: 't2', entityId: 'b', contentType: 'agent-session' }]]
  ])
  try {
    assert.equal(journal.queryFocus(ambiguous), null)
  } finally {
    ambiguous.close()
  }
  const invalid = partsDb([
    [['activeWorktreeId'], 'ws'],
    [['activeGroupIdByWorktree', 'ws'], 'group-1'],
    [['tabGroups', 'ws'], [{ id: 'group-1', activeTabId: 1 }]],
    [['unifiedTabs', 'ws'], [{ id: 1, entityId: 2, contentType: 'agent-session' }]]
  ])
  try {
    assert.equal(journal.queryFocus(invalid), null)
  } finally {
    invalid.close()
  }
})

test('opens focus only for a valid local Orca profile', () => {
  const root = tempRoot()
  try {
    assert.equal(journal.focus(currentEnv(root, 'linux')), null)
    assert.equal(journal.focus({ platform: 'darwin', root, sqlite: null }), null)
    assert.equal(journal.focus(currentEnv(root)), null)
    writeFileSync(join(root, 'orca-profile-index.json'), '{broken')
    assert.equal(journal.focus(currentEnv(root)), null)
    writeFileSync(join(root, 'orca-profile-index.json'), 'null')
    assert.equal(journal.focus(currentEnv(root)), null)
    writeProfile(root, 1)
    assert.equal(journal.focus(currentEnv(root)), null)
    writeProfile(root, '../escape')
    assert.equal(journal.focus(currentEnv(root)), null)
    writeProfile(root, 'profile-1', workspaceRows())
    assert.deepEqual(journal.focus(currentEnv(root)), { tab: 't1', id: 'a' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('maps journal failures to user-facing warnings', () => {
  const root = tempRoot()
  try {
    assert.equal(journal.withJournal(() => 'ok', () => 'failed', currentEnv(root, 'linux')), 'failed')
    assert.equal(journal.withJournal(() => 'ok', () => 'failed', {
      platform: 'darwin',
      root,
      sqlite: null
    }), 'failed')
    const db = new DatabaseSync(join(root, 'agent-session-domain.db'))
    db.exec('CREATE TABLE sample(value)')
    db.close()
    assert.equal(journal.withJournal(
      database => database.prepare('SELECT count(*) c FROM sample').get()?.c,
      () => -1,
      currentEnv(root)
    ), 0)
    assert.equal(journal.withJournal(
      () => {
        throw Object.assign(new Error('busy'), { code: 'ERR_SQLITE_ERROR' })
      },
      warning => warning,
      currentEnv(root)
    ), 'Orca 会话库忙或结构不兼容，请刷新重试。')
    assert.equal(journal.withJournal(
      () => { throw new Error('closed') },
      warning => warning,
      currentEnv(root)
    ), '本地会话统计不可用，请检查 Orca 版本及读取权限。')
    assert.equal(journal.withJournal(
      () => { throw 'closed' },
      warning => warning,
      currentEnv(root)
    ), '本地会话统计不可用，请检查 Orca 版本及读取权限。')
    assert.equal(journal.withJournal(
      () => 'never',
      warning => warning,
      currentEnv(join(root, 'missing'))
    ), '本地会话统计不可用，请检查 Orca 版本及读取权限。')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('reads the complete active conversation', () => {
  const root = tempRoot()
  try {
    writeProfile(root, 'profile-1', workspaceRows())
    createJournalDb(join(root, 'agent-session-domain.db'), {
      records: [['a', { provider: 'codex', conversationName: 'Active' }]],
      turns: [{ id: 'a', ordinal: 1, usage: { kind: 'report', usedTokens: 123, windowTokens: 1000 } }],
      mappings: [['t1', 'a']]
    })
    const current = journal.readCurrent(currentEnv(root))
    assert.equal(current.warning, '')
    assert.equal(current.chat?.id, 'a')
    assert.equal(current.breakdown?.stats.toolCalls, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('returns actionable warnings for every incomplete active-session state', () => {
  const root = tempRoot()
  try {
    createJournalDb(join(root, 'agent-session-domain.db'), {})
    assert.match(journal.readCurrent(currentEnv(root)).warning, /未检测到活动聊天/)
    writeProfile(root, 'profile-1', workspaceRows())
    createJournalDb(join(root, 'agent-session-domain.db'), {
      records: [['a', { provider: 'codex' }]],
      mappings: []
    })
    assert.match(journal.readCurrent(currentEnv(root)).warning, /尚未同步/)
    createJournalDb(join(root, 'agent-session-domain.db'), {
      records: [['a', { provider: 'codex' }]],
      mappings: [['t1', 'a'], ['t1', 'a']]
    })
    assert.match(journal.readCurrent(currentEnv(root)).warning, /尚未同步/)
    createJournalDb(join(root, 'agent-session-domain.db'), {
      records: [['a', { provider: 'codex' }]],
      mappings: [['t1', 'b']]
    })
    assert.match(journal.readCurrent(currentEnv(root)).warning, /尚未同步/)
    createJournalDb(join(root, 'agent-session-domain.db'), {
      records: [],
      mappings: [['t1', 'a']]
    })
    assert.match(journal.readCurrent(currentEnv(root)).warning, /尚未写入/)

    createJournalDb(join(root, 'agent-session-domain.db'), {
      records: [['a', { provider: 'codex' }]],
      turns: [{ id: 'a', ordinal: 1 }],
      mappings: [['t1', 'a']]
    })
    const active = { tab: 't1', id: 'a' }
    assert.match(journal.readCurrent(currentEnv(root), () => null).warning, /未检测到活动聊天/)
    assert.match(journal.readCurrent(
      currentEnv(root),
      (() => {
        let call = 0
        return () => call++ === 0 ? active : null
      })()
    ).warning, /正在切换会话/)
    assert.match(journal.readCurrent(
      currentEnv(root),
      (() => {
        let call = 0
        return () => call++ === 0 ? active : { tab: 't2', id: 'a' }
      })()
    ).warning, /正在切换会话/)
    assert.match(journal.readCurrent(
      currentEnv(root),
      (() => {
        let call = 0
        return () => call++ === 0 ? active : { tab: 't1', id: 'b' }
      })()
    ).warning, /正在切换会话/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('registers the current-context panel requests and refresh command', async () => {
  const current = journal.unavailable('offline')
  const handlers = new Map<string, () => journal.Current>()
  const posts: Array<{ event: string; payload?: unknown }> = []
  const commands = new Map<string, () => unknown>()
  const fake = {
    panels: {
      handle: (name: string, handler: () => journal.Current) => handlers.set(name, handler),
      post: (event: string, payload?: unknown) => posts.push({ event, payload })
    },
    commands: {
      register: (id: string, command: () => unknown) => commands.set(id, command)
    }
  }
  main.activate(fake as never, () => current)
  assert.deepEqual(handlers.get('context.get-current')?.(), current)
  assert.deepEqual(handlers.get('context.refresh-current')?.(), current)
  assert.equal(commands.get('context-insight.refresh')?.(), '已请求刷新当前会话')
  assert.deepEqual(posts, [{ event: 'context.reload', payload: {} }])

  const worker = await mountWorker(main)
  try {
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
