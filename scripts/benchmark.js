// Synthetic fixtures only. Never walk real session roots, write to user caches or contact a provider.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { clearParserCache, discoverSessions, getParserCacheStats } from '../src/parsers.js'
import { recallFromSession, buildHandoffCapsule } from '../src/capsule.js'
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bench-'))
const dir = path.join(root, 'sessions')
const cache = (process.env.DSH_TAKEOVER_CACHE_FILE = path.join(root, 'cache.json'))
const report = {}
function timed(key, fn) {
  const start = performance.now()
  const result = fn()
  report[key] = Number((performance.now() - start).toFixed(1))
  return result
}
try {
  fs.mkdirSync(dir)
  const N = 32
  const files = []
  let bytes = 0
  for (let n = 0; n < N; n++) {
    const file = path.join(dir, 'rollout-bench-' + n + '.jsonl')
    const rows = [{ type: 'session_meta', payload: { id: 'bench-' + n, cwd: root } }]
    for (let i = 0; i < 80; i++) {
      rows.push({ role: 'user', content: i === 40 ? '禁止改动数据库表结构' : '请完成检查 ' + i })
      rows.push({
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'read-' + i,
          output: 'example output text. '.repeat(600) + (i === 79 ? 'NEEDLE_AT_END' : ''),
        },
      })
      rows.push({ role: 'assistant', content: '检查完成，下一步：验证测试 ' + i })
    }
    fs.writeFileSync(file, rows.map((x) => JSON.stringify(x)).join('\n') + '\n')
    bytes += fs.statSync(file).size
    files.push(file)
  }
  const run = () => discoverSessions({ codexRoot: dir, agent: 'codex', limit: 100 })
  const first = timed('coldMs', run)
  assert.equal(first.length, N)
  clearParserCache({ memoryOnly: true })
  timed('diskCacheMs', run)
  assert.equal(getParserCacheStats().diskHits, N)
  timed('warmMs', run)
  fs.appendFileSync(files[0], JSON.stringify({ role: 'user', content: '补充要求' }) + '\n')
  timed('oneChangedMs', run)
  assert.equal(getParserCacheStats().misses, 1)
  const sample = first.find((s) => s.sessionId === 'bench-1')
  const c = timed('capsuleMs', () => buildHandoffCapsule(sample))
  assert.match(c.markdown, /禁止改动数据库表结构/)
  const hit = timed('tailRecallMs', () => recallFromSession(sample, { query: 'NEEDLE_AT_END' }))
  assert.equal(hit.totalMatches, 1)
  assert.match(hit.turns[0].text, /NEEDLE_AT_END/)
  console.log(
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        sessions: N,
        rawMiB: +(bytes / 1048576).toFixed(2),
        cacheMiB: +(fs.statSync(cache).size / 1048576).toFixed(2),
        ...report,
        estimatedCapsuleTokens: c.capsuleTokens,
      },
      null,
      2,
    ),
  )
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
