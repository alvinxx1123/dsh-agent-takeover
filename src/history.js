import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

export const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
export const sourceKey = (s) => JSON.stringify([s.agent, s.sessionId])
export function checkpoint(s, count = s.turns.length) {
  const hash = createHash('sha256')
  for (const t of s.turns.slice(0, count)) {
    hash.update(JSON.stringify([t.index, t.role, t.toolName, t.isError, t.callId, t.originalHash || t.text]))
  }
  return { agent: s.agent, sessionId: s.sessionId, count, hash: hash.digest('hex'), cwd: s.cwd || '' }
}

export function deltaSession(s, record, cwd) {
  const before = record?.sources?.[0]
  if (
    !record?.sessionId ||
    record.cwd !== cwd ||
    record.sources.length !== 1 ||
    sourceKey(s) !== sourceKey(before) ||
    before.cwd !== (s.cwd || '') ||
    s.turns.length < before.count ||
    checkpoint(s, before.count).hash !== before.hash
  )
    throw new Error('源记录、目录或历史检查点已变化，请重新完整接力')
  const turns = s.turns.slice(before.count)
  if (!turns.length) throw new Error('没有新增记录')
  return {
    ...s,
    turns,
    turnCount: turns.length,
    preview: '上次接力后的新增进展',
    latestPlan: turns.some((t) => /^(update_plan|todowrite)$/i.test(t.toolName)) ? s.latestPlan : [],
    touchedFiles: [...new Set(turns.flatMap((t) => t.files || []))],
    estimatedRawTokens: Math.ceil(turns.reduce((n, t) => n + Buffer.byteLength(t.text), 0) / 4),
  }
}

export function createHistory(
  file = process.env.DSH_TAKEOVER_HISTORY_FILE || path.join(os.homedir(), '.dsh', 'takeover-history.json'),
) {
  let memory = []
  function list() {
    if (file === 'off') return memory
    if (!fs.existsSync(file)) return []
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(value)) throw new Error('接力历史格式无效')
    return value
  }
  function write(rows) {
    if (file === 'off') {
      memory = rows
      return
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = file + '.' + randomUUID()
    fs.writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  }
  return {
    list,
    clear: () => write([]),
    record(row) {
      const rows = list()
      const saved = { ...row, id: randomUUID(), at: new Date().toISOString() }
      write([saved, ...rows].slice(0, 100))
      return saved
    },
  }
}
