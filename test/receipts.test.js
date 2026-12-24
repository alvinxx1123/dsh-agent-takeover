import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createDshSessionAccess } from '../src/index.js'
import { createReceiptStore, createReceiptTracker } from '../src/receipts.js'

test('receipt lifecycle records progress, recall, usage, and a redacted reply preview', () => {
  const tracker = createReceiptTracker({ file: 'off', firstStepTimeoutMs: 1000, idleTimeoutMs: 2000 })
  const receipt = tracker.admitted({
    historyId: 'history-1',
    requestId: 'request-1',
    targetSessionId: 'target-1',
    cwd: '/tmp/project',
    baselineSeq: 7,
    sources: [{ agent: 'codex', sessionId: 'source-1', count: 4 }],
  })
  const base = receipt.admittedAt
  const event = (type, seq, offset, data = {}) => ({
    type,
    seq,
    time: base + offset,
    data,
  })

  tracker.onSessionEvent('target-1', event('turn/start', 8, 100, { turn: 1 }))
  tracker.onSessionEvent(
    'target-1',
    event('assistant/message', 9, 200, {
      message: { content: [{ type: 'text', text: 'Working. api_key=supersecretvalue' }] },
      usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 2, totalTokens: 15 },
    }),
  )
  tracker.onSessionEvent(
    'target-1',
    event('tool/call', 10, 300, { callId: 'call-1', name: 'takeover_recall' }),
  )
  tracker.onSessionEvent(
    'target-1',
    event('tool/result', 11, 400, { message: { toolCallId: 'call-1' } }),
  )
  tracker.onSessionEvent(
    'target-1',
    event('assistant/message', 12, 500, {
      message: { content: [{ type: 'text', text: 'Done. api_key=supersecretvalue' }] },
      usage: { outputTokens: 2 },
    }),
  )
  tracker.onSessionEvent('target-1', event('turn/end', 13, 600, { reason: { kind: 'completed' } }))
  // Duplicate seq is ignored.
  tracker.onSessionEvent('target-1', event('turn/start', 8, 700, { turn: 1 }))

  const view = tracker.views(base + 1000).find((item) => item.id === receipt.id)
  assert.equal(view.status, 'turn_completed')
  assert.equal(view.turnStarts, 1)
  assert.equal(view.turnEnds, 1)
  assert.equal(view.toolCallCount, 1)
  assert.equal(view.recallCalls, 1)
  assert.equal(view.toolRunning, false)
  assert.equal(view.usage.inputTokens, 10)
  assert.equal(view.usage.outputTokens, 5)
  assert.equal(view.usage.cacheReadTokens, 2)
  assert.equal(view.usage.totalTokens, 15)
  assert.equal(view.timeToFirstStepMs, 100)
  assert.equal(view.timeToFirstToolMs, 300)
  assert.equal(view.elapsedMs, 600)
  assert.equal(view.lastTurnEndReason, 'completed')
  assert.match(view.assistantPreview, /\[REDACTED\]/)
  assert.ok(!view.assistantPreview.includes('supersecretvalue'))
})

test('receipt detects first-step and idle stalls without flagging a running tool', () => {
  const tracker = createReceiptTracker({ file: 'off', firstStepTimeoutMs: 1000, idleTimeoutMs: 2000 })
  const receipt = tracker.admitted({ targetSessionId: 'target-2', baselineSeq: -1 })
  const base = receipt.admittedAt
  const event = (type, seq, offset, data = {}) => ({
    type,
    seq,
    time: base + offset,
    data,
  })

  let view = tracker.views(base + 1500).find((item) => item.id === receipt.id)
  assert.equal(view.status, 'stalled')
  assert.equal(view.stallReason, 'first_step')
  assert.equal(view.needsAttention, true)

  tracker.onSessionEvent('target-2', event('turn/start', 0, 1600, { turn: 1 }))
  view = tracker.views(base + 1600).find((item) => item.id === receipt.id)
  assert.equal(view.status, 'running')

  tracker.onSessionEvent(
    'target-2',
    event('tool/call', 1, 1700, { callId: 'pending-call', name: 'bash' }),
  )
  view = tracker.views(base + 10_000).find((item) => item.id === receipt.id)
  assert.equal(view.status, 'running')
  assert.equal(view.toolRunning, true)
  assert.equal(view.stalled, false)
  assert.equal(view.pendingToolCalls, 1)

  tracker.onSessionEvent(
    'target-2',
    event('tool/result', 2, 1800, { message: { toolCallId: 'pending-call' } }),
  )
  view = tracker.views(base + 5000).find((item) => item.id === receipt.id)
  assert.equal(view.status, 'stalled')
  assert.equal(view.stallReason, 'no_progress')
  assert.equal(view.stalledForMs, 3200)
  assert.equal(view.pendingToolCalls, 0)

  tracker.onSessionEvent(
    'target-2',
    event('turn/end', 3, 5100, {
      reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'token=supersecret' } },
    }),
  )
  view = tracker.views(base + 6000).find((item) => item.id === receipt.id)
  assert.equal(view.status, 'error')
  assert.match(view.lastError, /TRANSPORT/)
  assert.ok(!view.lastError.includes('supersecret'))
})

test('receipt store persists, reconciles after reload, and supports superseding and clearing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-takeover-receipts-'))
  const file = path.join(dir, 'receipts.json')
  try {
    const store = createReceiptStore(file)
    const first = createReceiptTracker({ store, firstStepTimeoutMs: 1000, idleTimeoutMs: 2000 })
    const receipt = first.admitted({
      historyId: 'history-1',
      targetSessionId: 'target-3',
      baselineSeq: 10,
    })
    const base = receipt.admittedAt
    const events = [
      { type: 'turn/start', seq: 11, time: base + 100, data: { turn: 1 } },
      { type: 'tool/call', seq: 12, time: base + 200, data: { callId: 'c1', name: 'takeover_recall' } },
      { type: 'tool/result', seq: 13, time: base + 300, data: { message: { toolCallId: 'c1' } } },
      { type: 'assistant/message', seq: 14, time: base + 400, data: { message: { content: [{ type: 'text', text: 'done' }] } } },
      { type: 'turn/end', seq: 15, time: base + 500, data: { reason: { kind: 'completed' } } },
    ]
    const readCalls = []
    const reloadedStore = createReceiptStore(file)
    const reloaded = createReceiptTracker({
      store: reloadedStore,
      readSessionEvents: async (sessionId, afterSeq) => {
        readCalls.push([sessionId, afterSeq])
        return events.filter((event) => event.seq > afterSeq)
      },
      firstStepTimeoutMs: 1000,
      idleTimeoutMs: 2000,
    })
    await reloaded.refresh()
    const view = reloaded.views(base + 1000).find((item) => item.id === receipt.id)
    assert.equal(view.status, 'turn_completed')
    assert.equal(view.toolCallCount, 1)
    assert.equal(view.recallCalls, 1)
    assert.deepEqual(readCalls[0], ['target-3', 10])

    reloaded.flush()
    const persisted = createReceiptStore(file).list().find((item) => item.id === receipt.id)
    assert.equal(persisted.phase, 'turn_completed')

    const activeStore = createReceiptStore('off')
    const active = createReceiptTracker({ store: activeStore })
    const older = active.admitted({ targetSessionId: 'target-4', baselineSeq: 0 })
    active.admitted({ targetSessionId: 'target-4', baselineSeq: 0 })
    const superseded = active.views(Date.now()).find((item) => item.id === older.id)
    assert.equal(superseded.status, 'superseded')

    reloaded.clear()
    assert.equal(reloaded.views(base + 1000).length, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('session access bridges DSH events and inspect surfaces', async () => {
  const calls = []
  const eventsController = {
    async events(request) {
      calls.push(request)
      if (request.maxMessages === 1) return { records: [], hasMore: false, cursor: 12 }
      if (request.beforeSeq === undefined) {
        return {
          records: [
            { type: 'event', event: { type: 'turn/end', seq: 11 } },
            { type: 'event', event: { type: 'turn/start', seq: 12 } },
          ],
          hasMore: true,
          cursor: 12,
        }
      }
      return {
        records: [
          { type: 'event', event: { type: 'assistant/message', seq: 9 } },
          { type: 'event', event: { type: 'step/start', seq: 10 } },
        ],
        hasMore: false,
        cursor: 12,
      }
    },
  }
  const eventsAccess = createDshSessionAccess(() => eventsController)
  assert.equal(await eventsAccess.readBaseline('sess-1'), 12)
  const read = await eventsAccess.readSessionEvents('sess-1', 9)
  assert.deepEqual(read.map((event) => event.seq), [10, 11, 12])
  assert.ok(calls.every((request) => request.address.kind === 'session'))
  assert.ok(calls.some((request) => request.beforeSeq === 11))

  const inspectAccess = createDshSessionAccess(() => ({
    async inspect() {
      return { events: [{ seq: 1 }, { seq: 3 }, { seq: 4 }] }
    },
  }))
  assert.equal(await inspectAccess.readBaseline('sess-2'), 4)
  const inspected = await inspectAccess.readSessionEvents('sess-2', 1)
  assert.deepEqual(inspected.map((event) => event.seq), [3, 4])
})
