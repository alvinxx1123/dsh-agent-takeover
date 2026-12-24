import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { redactSensitiveText as mask } from './privacy.js'

const MAX_RECEIPTS = 100
const MAX_PREVIEW_CHARS = 240
const MAX_ERROR_CHARS = 200
const MAX_PENDING_CALLS = 100
const TERMINAL_PHASES = new Set(['turn_completed', 'error', 'stopped', 'superseded'])
const USAGE_FIELDS = [
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
]

function envTimeout(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function cloneReceipt(row) {
  return {
    ...row,
    sources: Array.isArray(row.sources) ? row.sources.map((source) => ({ ...source })) : [],
    pendingCalls: Array.isArray(row.pendingCalls) ? [...row.pendingCalls] : [],
    handoffTools: { ...(row.handoffTools || {}) },
    usage: { ...(row.usage || {}) },
  }
}

export function createReceiptStore(
  file = process.env.DSH_TAKEOVER_RECEIPT_FILE ||
    path.join(os.homedir(), '.dsh', 'takeover-receipts.json'),
) {
  let rows = load()
  let timer = null
  let dirty = false

  function load() {
    if (file === 'off') return []
    try {
      if (!fs.existsSync(file)) return []
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))
      return Array.isArray(value) ? value.slice(0, MAX_RECEIPTS) : []
    } catch {
      return []
    }
  }

  function persist() {
    dirty = false
    if (file === 'off') return
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomUUID()}`
    fs.writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  }

  function schedule() {
    dirty = true
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      if (!dirty) return
      try {
        persist()
      } catch {
        // Keep the in-memory receipt; the next successful write catches up.
      }
    }, 250)
    timer.unref?.()
  }

  return {
    list: () => rows.map(cloneReceipt),
    record(row) {
      const value = { ...row, id: row.id || randomUUID(), at: row.at || new Date().toISOString() }
      rows = [value, ...rows].slice(0, MAX_RECEIPTS)
      persist()
      return cloneReceipt(value)
    },
    update(id, patch) {
      const index = rows.findIndex((row) => row.id === id)
      if (index < 0) return null
      rows[index] = { ...rows[index], ...patch }
      schedule()
      return cloneReceipt(rows[index])
    },
    clear() {
      rows = []
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      persist()
    },
    flush() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (dirty) persist()
    },
  }
}

function reasonKind(reason) {
  if (typeof reason === 'string') return reason
  if (reason && typeof reason === 'object' && typeof reason.kind === 'string') return reason.kind
  return 'stopped'
}

function eventError(reason) {
  const error = reason?.error
  if (!error) return ''
  const parts = []
  if (typeof error.code === 'string' && error.code) parts.push(error.code)
  if (typeof error.message === 'string' && error.message) parts.push(error.message)
  if (!parts.length) return ''
  return mask(parts.join(': ')).slice(0, MAX_ERROR_CHARS)
}

function assistantText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

function addUsage(receipt, usage) {
  if (!usage || typeof usage !== 'object') return
  for (const field of USAGE_FIELDS) {
    if (Number.isFinite(usage[field])) {
      receipt.usage[field] = (receipt.usage[field] || 0) + usage[field]
    }
  }
}

function applyEvent(previous, event, fallbackNow = Date.now()) {
  if (!event || typeof event.type !== 'string') return previous
  const receipt = cloneReceipt(previous)
  const seq = Number(event.seq)
  if (
    Number.isFinite(seq) &&
    Number.isFinite(receipt.lastSeq) &&
    seq <= receipt.lastSeq
  ) {
    return previous
  }

  const time = Number.isFinite(event.time) ? event.time : fallbackNow
  const data = event.data && typeof event.data === 'object' ? event.data : {}
  receipt.lastEventAt = Math.max(receipt.lastEventAt || 0, time)
  receipt.lastEventType = event.type
  receipt.eventCount = (receipt.eventCount || 0) + 1

  switch (event.type) {
    case 'turn/start':
      receipt.turnStarts = (receipt.turnStarts || 0) + 1
      receipt.startedAt = receipt.startedAt || time
      receipt.phase = 'running'
      receipt.endedAt = null
      break
    case 'step/start':
      if (receipt.phase === 'admitted') {
        receipt.startedAt = receipt.startedAt || time
        receipt.phase = 'running'
        receipt.endedAt = null
      }
      break
    case 'assistant/message':
      if (receipt.phase === 'admitted') {
        receipt.startedAt = receipt.startedAt || time
        receipt.phase = 'running'
        receipt.endedAt = null
      }
      receipt.firstAssistantAt = receipt.firstAssistantAt || time
      addUsage(receipt, data.usage)
      {
        const text = assistantText(data.message)
        if (text) receipt.assistantPreview = mask(text.replace(/\s+/g, ' ')).slice(0, MAX_PREVIEW_CHARS)
      }
      break
    case 'tool/call': {
      if (receipt.phase === 'admitted') {
        receipt.startedAt = receipt.startedAt || time
        receipt.phase = 'running'
        receipt.endedAt = null
      }
      receipt.toolCallCount = (receipt.toolCallCount || 0) + 1
      receipt.firstToolAt = receipt.firstToolAt || time
      if (typeof data.callId === 'string' && data.callId && !receipt.pendingCalls.includes(data.callId)) {
        receipt.pendingCalls.push(data.callId)
        if (receipt.pendingCalls.length > MAX_PENDING_CALLS) {
          receipt.pendingCalls = receipt.pendingCalls.slice(-MAX_PENDING_CALLS)
        }
      }
      if (typeof data.name === 'string' && data.name.startsWith('takeover_')) {
        receipt.handoffTools[data.name] = (receipt.handoffTools[data.name] || 0) + 1
      }
      break
    }
    case 'tool/result': {
      const callId = data.message?.toolCallId || data.callId
      if (typeof callId === 'string' && callId) {
        receipt.pendingCalls = receipt.pendingCalls.filter((id) => id !== callId)
      }
      if (data.error || data.message?.isError) {
        receipt.toolErrorCount = (receipt.toolErrorCount || 0) + 1
      }
      break
    }
    case 'turn/end': {
      receipt.turnEnds = (receipt.turnEnds || 0) + 1
      receipt.pendingCalls = []
      const kind = reasonKind(data.reason)
      receipt.lastTurnEndReason = kind
      receipt.endedAt = time
      if (kind === 'completed' || kind === 'max-tokens') {
        receipt.phase = 'turn_completed'
      } else if (kind === 'error') {
        receipt.phase = 'error'
        const detail = eventError(data.reason)
        if (detail) receipt.lastError = detail
      } else {
        receipt.phase = 'stopped'
      }
      break
    }
    default:
      break
  }

  if (Number.isFinite(seq)) receipt.lastSeq = Math.max(receipt.lastSeq ?? -1, seq)
  return receipt
}

function deriveReceipt(row, now, firstStepTimeoutMs, idleTimeoutMs) {
  const receipt = cloneReceipt(row)
  delete receipt.pendingCalls
  const admittedAt = Number.isFinite(receipt.admittedAt) ? receipt.admittedAt : now
  const lastEventAt = Number.isFinite(receipt.lastEventAt) ? receipt.lastEventAt : admittedAt
  const pendingToolCalls = Array.isArray(row.pendingCalls) ? row.pendingCalls.length : 0
  let status = receipt.phase || 'admitted'
  let stalled = false
  let stallReason = null
  let stalledForMs = 0

  if (receipt.phase === 'admitted' && !receipt.startedAt) {
    const waited = Math.max(0, now - admittedAt)
    if (waited > firstStepTimeoutMs) {
      status = 'stalled'
      stalled = true
      stallReason = 'first_step'
      stalledForMs = waited
    }
  } else if (receipt.phase === 'running' && pendingToolCalls === 0) {
    const idle = Math.max(0, now - lastEventAt)
    if (idle > idleTimeoutMs) {
      status = 'stalled'
      stalled = true
      stallReason = 'no_progress'
      stalledForMs = idle
    }
  }

  const terminal = TERMINAL_PHASES.has(receipt.phase)
  const endAt = terminal ? receipt.endedAt || lastEventAt || admittedAt : now
  return {
    ...receipt,
    status,
    stalled,
    stallReason,
    stalledForMs,
    needsAttention: status === 'stalled' || status === 'error' || status === 'stopped',
    pendingToolCalls,
    toolRunning: receipt.phase === 'running' && pendingToolCalls > 0,
    recallCalls: receipt.handoffTools?.takeover_recall || 0,
    elapsedMs: Math.max(0, endAt - admittedAt),
    timeToFirstStepMs: receipt.startedAt ? Math.max(0, receipt.startedAt - admittedAt) : null,
    timeToFirstAssistantMs: receipt.firstAssistantAt
      ? Math.max(0, receipt.firstAssistantAt - admittedAt)
      : null,
    timeToFirstToolMs: receipt.firstToolAt ? Math.max(0, receipt.firstToolAt - admittedAt) : null,
    observedAt: now,
  }
}

export function createReceiptTracker(options = {}) {
  const store = options.store || createReceiptStore(options.file)
  const readSessionEvents =
    typeof options.readSessionEvents === 'function' ? options.readSessionEvents : null
  const firstStepTimeoutMs =
    Number.isFinite(options.firstStepTimeoutMs) && options.firstStepTimeoutMs > 0
      ? options.firstStepTimeoutMs
      : envTimeout('DSH_TAKEOVER_FIRST_STEP_TIMEOUT_MS', 120_000)
  const idleTimeoutMs =
    Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
      ? options.idleTimeoutMs
      : envTimeout('DSH_TAKEOVER_IDLE_TIMEOUT_MS', 300_000)
  let refreshing = null

  function admitted(payload = {}) {
    const now = Date.now()
    const targetSessionId = String(payload.targetSessionId || '')
    if (!targetSessionId) throw new Error('Missing target session id')
    for (const row of store.list()) {
      if (
        row.targetSessionId === targetSessionId &&
        !TERMINAL_PHASES.has(row.phase) &&
        row.phase !== 'superseded'
      ) {
        store.update(row.id, { phase: 'superseded', endedAt: now, supersededAt: now })
      }
    }
    const baseline =
      Number.isFinite(payload.baselineSeq) ? payload.baselineSeq : payload.baselineSeq === -1 ? -1 : null
    const receipt = {
      historyId: payload.historyId || null,
      requestId: payload.requestId || null,
      targetSessionId,
      targetTitle: payload.targetTitle || '',
      cwd: payload.cwd || '',
      incremental: Boolean(payload.incremental),
      sources: Array.isArray(payload.sources) ? payload.sources : [],
      admittedAt: now,
      baselineSeq: baseline,
      lastSeq: baseline ?? -1,
      lastEventAt: now,
      lastEventType: 'admitted',
      eventCount: 0,
      phase: 'admitted',
      startedAt: null,
      firstAssistantAt: null,
      firstToolAt: null,
      endedAt: null,
      turnStarts: 0,
      turnEnds: 0,
      toolCallCount: 0,
      toolErrorCount: 0,
      pendingCalls: [],
      handoffTools: {},
      usage: {},
      assistantPreview: '',
      lastTurnEndReason: null,
      lastError: '',
    }
    return store.record(receipt)
  }

  function onSessionEvent(sessionId, event) {
    try {
      const target = String(sessionId || '')
      if (!target) return false
      const latest = store.list().find((row) => row.targetSessionId === target)
      if (!latest || latest.phase === 'superseded') return false
      const next = applyEvent(latest, event)
      if (next === latest) return false
      store.update(latest.id, next)
      return true
    } catch {
      return false
    }
  }

  async function doRefresh() {
    if (!readSessionEvents) return
    const rows = store.list()
    const seen = new Set()
    for (const row of rows) {
      if (seen.has(row.targetSessionId)) continue
      seen.add(row.targetSessionId)
      if (TERMINAL_PHASES.has(row.phase) || row.baselineSeq === null) continue
      try {
        const events = await readSessionEvents(row.targetSessionId, row.lastSeq)
        if (!Array.isArray(events) || !events.length) continue
        // Re-read after the await: a live session/event may have advanced the receipt.
        const latest = store.list().find((item) => item.id === row.id)
        if (!latest) continue
        let current = latest
        const ordered = events
          .filter((event) => event && typeof event === 'object')
          .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
        for (const event of ordered) current = applyEvent(current, event)
        if (current !== latest) store.update(row.id, current)
      } catch {
        // A target session may be temporarily unreadable; keep the last known state.
      }
    }
  }

  function refresh() {
    if (!readSessionEvents) return Promise.resolve()
    if (!refreshing) {
      refreshing = doRefresh().finally(() => {
        refreshing = null
      })
    }
    return refreshing
  }

  return {
    admitted,
    onSessionEvent,
    refresh,
    clear: () => store.clear(),
    flush: () => store.flush?.(),
    views(now = Date.now()) {
      return store.list().map((row) => deriveReceipt(row, now, firstStepTimeoutMs, idleTimeoutMs))
    },
    timeouts: { firstStepTimeoutMs, idleTimeoutMs },
  }
}
