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
