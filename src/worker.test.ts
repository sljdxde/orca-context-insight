import { DatabaseSync } from 'node:sqlite'
import { queryBreakdown, queryChats, queryFocus } from './journal'

import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('refreshes the context snapshot', async () => {
  const host = mockHost({
    results: {
      'agent.listSessions': () => ({
        sessions: [{
          sessionId: 'session-1',
          agent: 'codex',
          title: 'Test session',
          workspaceId: 'ws-1',
          hostId: 'local',
          branch: 'main',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messageCount: 3,
          totalTokens: 1200,
          running: true
        }],
        truncated: false
      })
    }
  })
  const worker = await mountWorker(main, { host })
  const snapshot = await worker.request('context.refresh')
  assert.equal(snapshot.sessions.length, 1)
  assert.equal(snapshot.summary.tokens, 1200)
  assert.equal(snapshot.agents[0]?.agent, 'codex')
  assert.equal(snapshot.buckets.length, 30)
  assert.ok(Array.isArray(snapshot.toolStats))
  assert.ok(Array.isArray(snapshot.milestones))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('keeps Orca reports and estimates separate across agents and epochs', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE agent_session_records(session_id,record_json);
      CREATE TABLE journal_chat_state(session_id,epoch);
      CREATE TABLE journal_items(session_id,epoch,ordinal,kind,root,hidden,subagent_row,payload_json);
      INSERT INTO journal_chat_state VALUES ('a',2), ('b',2), ('c',2);
      INSERT INTO agent_session_records VALUES
        ('a','{"provider":"codex","conversationName":"same"}'),
        ('b','{"provider":"antigravity","conversationName":"same"}'),
        ('c','{"provider":"other"}');
    `)
    const add = (id: string, ordinal: number, used: object, epoch = 2, hidden = 0, child = 0) =>
      db.prepare("INSERT INTO journal_items VALUES (?,?,?,'turn',1,?,?,?)").run(id, epoch, ordinal, hidden, child,
        JSON.stringify({ body: { privateText: 'not-for-panel', contextUsage: { used, window: { tokens: 1000 } } } }))
    const report = { kind: 'report', usedTokens: 130900, windowTokens: 950000, capturedAt: 20 }
    add('a', 2, report)
    add('a', 1, { ...report, usedTokens: 200000 })
    add('a', 3, report, 1)
    add('a', 4, report, 2, 1)
    add('a', 5, report, 2, 0, 1)
    add('b', 1, { kind: 'estimate', usage: { inputTokens: 12, cacheReadInputTokens: 10,
      cacheCreationInputTokens: 3, outputTokens: 5 } })
    add('c', 1, { ...report, usedTokens: -5 })
    add('c', 2, { ...report, usedTokens: '12' })
    add('c', 3, { kind: 'estimate', usage: {} })
    const chats = queryChats(db)
    assert.equal(chats.length, 3)
    assert.deepEqual(queryChats(db, 'b').map(chat => chat.id), ['b'])
    assert.equal(chats[0]?.turns, 2)
    assert.deepEqual(chats[0]?.readings.at(-1), { at: 20, used: 130900, capacity: 950000, estimated: false, cached: null, durationMs: null, turnState: null, categories: [] })
    assert.deepEqual(chats.find(c => c.id === 'b')?.readings, [{ at: 0, used: 30, capacity: 1000, estimated: true, cached: 10, durationMs: null, turnState: null, categories: [] }])
    assert.deepEqual(chats.find(c => c.id === 'c')?.readings, [])
    assert.equal(JSON.stringify(chats).includes('not-for-panel'), false)
  } finally {
    db.close()
  }
})

test('counts only visible records after compaction and keeps tool payloads private', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE journal_chat_state(session_id,epoch);
      CREATE TABLE journal_items(session_id,epoch,ordinal,kind,root,hidden,subagent_row,payload_json,message_role,context_clear);
      INSERT INTO journal_chat_state VALUES ('a',2), ('b',2);
    `)
    function add(id: string, ordinal: number, kind: string, body: object, hidden = 0) {
      db.prepare("INSERT INTO journal_items VALUES (?,2,?,?,1,?,0,?,'user',0)").run(id, ordinal, kind, hidden,
        JSON.stringify({ observedAt: ordinal, body }))
    }
    const message = { blocks: [{ text: '一二' }, { text: 'abc' }] }
    add('a', 1, 'message', message)
    add('a', 2, 'status', { compaction: { tokensAfter: 300 } })
    add('a', 3, 'message', message)
    add('a', 4, 'tool-call', { name: 'shell', callId: 'never-export', input: { x: 'test' }, output: { byteLength: 900, truncated: true, head: 'private' } })
    add('a', 5, 'message', message, 1)
    add('a', 6, 'tool-call', { name: 'shell', input: {} })
    add('a', 7, 'tool-call', { name: 'read', output: { truncated: false, head: 'abc' } })
    add('b', 6, 'message', message)
    assert.deepEqual(queryBreakdown(db, 'a'), {
      boundary: 'compact', warning: '',
      stats: {
        compactions: 1, clears: 0, subagents: 0,
        userMessages: 1, assistantReplies: 0, reasoningSteps: 0,
        toolCalls: 3, reads: 1, writes: 0, commands: 2
      },
      entries: [
        { kind: 'output', at: 7, size: 3, bytes: false, tool: 'read', call: 3 },
        { kind: 'input', at: 6, size: 2, bytes: false, tool: 'shell', call: 2 },
        { kind: 'output', at: 4, size: 900, bytes: true, tool: 'shell', call: 1 },
        { kind: 'input', at: 4, size: 12, bytes: false, tool: 'shell', call: 1 },
        { kind: 'user', at: 3, size: 5, bytes: false }
      ]
    })
    assert.equal(queryBreakdown(db, 'b').entries.length, 1)
    assert.equal(queryBreakdown(db, "a' OR 1=1").entries.length, 0)
  } finally {
    db.close()
  }
})

test('follows the active group and clears focus for non-chat tabs', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE profile_state_document_parts(domain,part_key,payload)')
    const put = (key: string[], value: unknown) =>
      db.prepare("INSERT INTO profile_state_document_parts VALUES ('workspaceSession',?,?)").run(JSON.stringify(key), JSON.stringify(value))
    put(['activeWorktreeId'], 'ws')
    put(['activeGroupIdByWorktree','ws'], 'left')
    put(['tabGroups','ws'], [{ id:'left', activeTabId:'t1' }, { id:'right', activeTabId:'t2' }])
    put(['unifiedTabs','ws'], [
      { id:'t1', entityId:'a', contentType:'agent-session' },
      { id:'t2', entityId:'b', contentType:'agent-session' },
      { id:'t3', entityId:'c', contentType:'file' }
    ])
    assert.deepEqual(queryFocus(db), { tab:'t1', id:'a' })
    db.exec("UPDATE profile_state_document_parts SET payload=json_quote('right') WHERE json_extract(part_key,'$[0]')='activeGroupIdByWorktree'")
    assert.deepEqual(queryFocus(db), { tab:'t2', id:'b' })
    db.exec("UPDATE profile_state_document_parts SET payload=json_set(payload,'$[1].activeTabId','t3') WHERE json_extract(part_key,'$[0]')='tabGroups'")
    assert.equal(queryFocus(db), null)
  } finally {
    db.close()
  }
})
