import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Readable } from 'node:stream'
import { createRequire } from 'node:module'
import { buildHandoffCapsule, buildMultiSessionCapsule, recallFromSession } from '../src/capsule.js'
import { parseCodexSession, parseClaudeSession, clearParserCache } from '../src/parsers.js'
import { createTakeoverHandler } from '../src/server.js'
import { createAdapterRegistry } from '../src/adapters.js'
import { refineCapsule } from '../src/refiner.js'
import { checkpoint, deltaSession } from '../src/history.js'
import { taskProfile, describeSession, evidence } from '../src/context.js'
import { redactSensitiveText } from '../src/privacy.js'
const { handleLaunchOnClient } = createRequire(import.meta.url)('../client/index.cjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takeover-v1-'))
process.env.DSH_TAKEOVER_ADAPTERS = path.join(root, 'adapters.json')
process.env.DSH_TAKEOVER_CACHE_FILE = path.join(root, 'cache.json')
process.env.DSH_TAKEOVER_RECEIPT_FILE = 'off'
test.after(() => fs.rmSync(root, { recursive: true, force: true }))
const user = (content) => ({ role: 'user', content })
const assistant = (content) => ({ role: 'assistant', content })
const err = (message) => ({ type: 'event_msg', payload: { type: 'error', message } })
const tool = (payload) => ({ type: 'response_item', payload })
function setup(id, items, cwd = root) {
  const dir = path.join(root, 'case-' + id)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'rollout-' + id + '.jsonl')
  const entries = [{ type: 'session_meta', payload: { id, cwd } }, ...items]
  fs.writeFileSync(file, entries.map((x) => JSON.stringify(x)).join('\n') + '\n')
  return parseCodexSession(file)
}
function api(opts) {
  const handler = createTakeoverHandler({
    claudeRoots: [],
    antigravityRoots: [],
    geminiTmpRoot: root + '/none',
    historyFile: 'off',
    ...opts,
  })
  return async (route, body) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
    req.method = body ? 'POST' : 'GET'
    req.headers = { host: 'localhost' }
    req.url = '/api/' + route
    let status, json
    await handler(req, {
      writeHead(n) {
        status = n
      },
      end(buf) {
        json = JSON.parse(String(buf))
      },
    })
    return { status, ...json }
  }
}
test('Codex cold cache keeps exact JSONL locations, deep hits and paged pins', () => {
  const s = setup('long', [
    user('目标为长文检索'),
    assistant('数据\n'.repeat(1500) + 'unique_tail ' + '原文'.repeat(2555)),
  ])
  clearParserCache({ memoryOnly: true })
  const cached = parseCodexSession(s.filePath)
  const t = recallFromSession(cached, { query: 'unique_tail' }).turns[0]
  assert(t.offset > 0 && t.nextOffset > 0)
  assert.match(t.text, /unique_tail/)
  assert.match(buildHandoffCapsule(cached, { pinnedTurns: [t] }).markdown, /unique_tail/)
  assert.equal(recallFromSession(cached, { startTurn: 2, offset: t.nextOffset }).turns[0].nextOffset, null)
  fs.appendFileSync(s.filePath, '\n')
  assert.throws(() => recallFromSession(cached, { query: 'unique_tail' }), /更新/)
})
test('Claude multi-block turn locations preserve a long tool result and following text', () => {
  const file = path.join(root, 'claude.jsonl')
  fs.writeFileSync(
    file,
    JSON.stringify({
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'a', content: 'log '.repeat(900) + 'command_end' },
          { type: 'text', text: 'message '.repeat(800) + 'dialogue_end' },
        ],
      },
    }),
  )
  const s = parseClaudeSession(file)
  assert.equal(recallFromSession(s, { query: 'command_end' }).turns[0].turn, 1)
  assert.equal(recallFromSession(s, { query: 'dialogue_end', dialogueOnly: true }).turns[0].turn, 2)
})
test('older entries beyond 80 resolve and ambiguous IDs cannot select another source', () => {
  const dir = path.join(root, 'many')
  fs.mkdirSync(dir)
  for (let i = 0; i < 95; i++) {
    const f = path.join(dir, 'rollout-' + i + '.jsonl')
    fs.writeFileSync(
      f,
      [{ type: 'session_meta', payload: { id: 'many-' + i, cwd: root } }, user('测试')]
        .map((x) => JSON.stringify(x))
        .join('\n'),
    )
    fs.utimesSync(f, 100 + i, 100 + i)
  }
  const reg = createAdapterRegistry({ codexRoot: dir })
  assert.equal(reg.findSession({ agent: 'codex', sessionId: 'many-0' }).sessionId, 'many-0')
  assert.throws(() => reg.findSession({ agent: 'codex', sessionId: 'many-' }), /多个/)
})
test('historical quota, active context overflow and explicit recovery evidence', () => {
  const s = setup('recovery', [
    user('fix npm tests'),
    err('429 too many requests'),
    assistant('progress resumed'),
  ])
  assert(s.hadQuota && !s.quotaHit && !s.interruptedMidTurn)
  assert.equal(setup('window', [user('检查'), err('context length exceeded')]).state, 'context')
  const call = (id, cmd) =>
    tool({ type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd }) })
  const result = (id, output) => tool({ type: 'function_call_output', call_id: id, output })
  const active = setup('execution', [
    call('a', 'npm test'),
    result('a', 'exit code 1'),
    call('b', 'cat notes'),
    result('b', 'exit code 0'),
    call('c', 'npm lint'),
    result('c', 'exit code 0'),
    call('d', 'npm test'),
    result('d', 'exit code 0'),
  ])
  const steps = evidence([active])
  assert.deepEqual(
    steps.events.filter((x) => x.recovery).map((x) => x.turn),
    [8],
  )
  assert.equal(steps.pending.length, 0)
})
test('prioritizes mid-session constraints and reports overflow', () => {
  const s = setup(
    'constraints',
    Array.from({ length: 36 }, (_, i) => user(i === 15 ? '禁止修改 API 路径' : '普通任务 ' + i)),
  )
  const c = buildHandoffCapsule(s, { detail: 'compact' })
  assert(c.userConstraints.some((u) => u.turn === 16))
  assert.equal(c.checks.omitted, 30)
  assert.equal(c.rawTokens, s.estimatedRawTokens)
  const p = buildHandoffCapsule(setup('extra', [user('检查 '.repeat(900) + '不要删除配置')]))
  assert.match(p.userConstraints[0].text, /不要删除配置/)
})
test('later plan wins and non-target project cannot populate the plan', () => {
  const old = {
    ...setup('old', [user('任务甲')]),
    latestPlan: [{ step: 'test', status: 'pending' }],
    updatedAt: '2026-01-01',
  }
  const newer = {
    ...old,
    sessionId: 'newer',
    latestPlan: [{ step: 'test', status: 'completed' }],
    updatedAt: '2026-01-02',
  }
  const other = {
    ...old,
    sessionId: 'foreign',
    cwd: '/other',
    latestPlan: [{ step: 'foreign task', status: 'pending' }],
  }
  const c = buildMultiSessionCapsule([old, other, newer], { cwd: root })
  assert.equal(c.planItems.length, 1)
  assert.equal(c.planItems[0].status, 'completed')
  assert.equal(c.checks.references, 1)
})
test('mask all model fields and keep user-approved plan after refinement', async () => {
  const email = 'fake@example.org'
  const c = buildHandoffCapsule(setup('privacy', [user('check ' + email)]), {
    customNextSteps: [{ step: 'approved ' + email }],
    supplements: [email],
  })
  assert(!c.markdown.includes(email))
  const r = await refineCapsule(c, {
    refineMode: 'host',
    hostCompleter: async (prompt) => {
      assert(!prompt.includes(email))
      return { text: JSON.stringify({ mission: 'check ' + email, nextSteps: [{ step: 'unapproved' }] }) }
    },
  })
  assert(r.refinement.applied)
  assert(!r.markdown.includes(email))
  assert.match(r.nextSteps[0].step, /^approved/)
  assert.equal(
    redactSensitiveText(redactSensitiveText('api_key=secret123456')),
    redactSensitiveText('api_key=secret123456'),
  )
})
test('history prefix rejects rewritten logs even beyond preview', () => {
  const s = setup('prefix', [user('long text '.repeat(350) + 'end A')])
  const h = { sessionId: 'dsh', cwd: root, sources: [checkpoint(s)] }
  const t = setup('prefix', [user('long text '.repeat(350) + 'end B'), user('new')])
  assert.throws(() => deltaSession(t, h, root), /检查点/)
})
test('host requires a current ticket, retries on same session and sends delta once', async () => {
  const s = setup('launch', [user('第一项任务')])
  const calls = []
  const invoke = api({
    codexRoot: path.dirname(s.filePath),
    sessionLauncher: async (p) => {
      calls.push(p)
      return { launched: true, sessionId: 'host-id', autoSent: calls.length > 1 }
    },
  })
  const options = { sessions: [{ agent: 'codex', sessionId: s.sessionId }] }
  const c = await invoke('capsule', options)
  assert.equal(c.status, 200)
  const payload = { cwd: root, markdown: c.markdown, ticket: c.ticket }
  assert.equal((await invoke('launch', { ...payload, markdown: 'different' })).status, 409)
  assert.equal((await invoke('launch', payload)).autoSent, false)
  assert.equal((await invoke('sessions')).history.length, 0)
  assert((await invoke('launch', payload)).autoSent)
  assert((await invoke('launch', payload)).autoSent)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].existingId, 'host-id')
  assert.equal(calls[1].requestId, calls[0].requestId)
  const h = (await invoke('sessions')).history[0]
  assert.equal((await invoke('capsule', { ...options, historyId: h.id })).status, 400)
  fs.appendFileSync(s.filePath, JSON.stringify(user('新增约束')) + '\n')
  const delta = await invoke('capsule', { ...options, historyId: h.id })
  assert.match(delta.markdown, /新增约束/)
  assert.doesNotMatch(delta.markdown, /第一项任务/)
  assert((await invoke('launch', { ...payload, markdown: delta.markdown, ticket: delta.ticket })).autoSent)
  assert.equal(calls[2].existingId, 'host-id')
})
test('stale source cannot launch and partial merges are rejected', async () => {
  const s = setup('stale', [user('检查')])
  const invoke = api({
    codexRoot: path.dirname(s.filePath),
    sessionLauncher: () => assert.fail('sent stale work'),
  })
  const c = await invoke('capsule', { sessionId: 'stale', agent: 'codex' })
  fs.appendFileSync(s.filePath, JSON.stringify(user('new correction')) + '\n')
  assert.equal((await invoke('launch', { ticket: c.ticket, markdown: c.markdown, cwd: root })).status, 409)
  assert.equal(
    (
      await invoke('capsule', {
        sessions: [
          { agent: 'codex', sessionId: 'stale' },
          { agent: 'codex', sessionId: 'missing' },
        ],
      })
    ).status,
    400,
  )
})
test('UI bridge must actually open a session', async () => {
  assert.equal((await handleLaunchOnClient({ layout: { selectPanel() {} } }, { sessionId: '' })).ok, false)
})
test('task routing, override and title fallback', () => {
  for (const [id, x] of Object.entries({
    career: '简历',
    design: '设计稿',
    code: '代码',
    data: '数据集',
    research: '论文',
  }))
    assert.equal(taskProfile(x).id, id)
  assert.equal(taskProfile('代码', 'research').id, 'research')
  assert.equal(
    describeSession({
      preview: '[code]',
      turns: [{ role: 'user', text: 'a' }],
      latestPlan: [{ step: '核对实验' }],
    }).title,
    '核对实验',
  )
})

test('workspace choice required, no other project step enters execution plan', async () => {
  const registry = { findSession: ({ sessionId }) => sessions.find((s) => s.sessionId === sessionId) }
  const sessions = [
    setup('scope1', [user('check task')]),
    setup('scope2', [user('other task')], root + '/other'),
  ]
  const invoke = api({ registry })
  const refs = sessions.map(({ agent, sessionId }) => ({ agent, sessionId }))
  assert.equal((await invoke('capsule', { sessions: refs })).status, 400)
  const c = await invoke('capsule', { sessions: refs, cwd: root })
  assert.equal(c.checks.references, 1)
  assert.deepEqual(
    c.nextSteps.map((t) => t.step),
    ['check task'],
  )
})
test('refinement preview is bound to the confirmed fields', async () => {
  const s = setup('review', [user('导师要求保留消融结果，正文写入表 2。')])
  let n = 0
  const invoke = api({
    codexRoot: path.dirname(s.filePath),
    hostCompleter: async () => {
      n++
      return { text: '{"mission":"整理消融实验"}' }
    },
  })
  const params = { sessionId: 'review', agent: 'codex' }
  const local = await invoke('capsule', params)
  assert.equal(local.task.id, 'research')
  assert(local.task.focus.some((f) => f.turn === 1))
  const next = { ...params, previewTicket: local.ticket, refineMode: 'host' }
  assert.equal((await invoke('capsule', { ...next, supplements: ['extra'] })).status, 409)
  assert.equal(n, 0)
  assert.equal((await invoke('capsule', next)).refinement.applied, true)
  assert.equal(n, 1)
})
test('delta refuses a new git branch and staged edits invalidate the preview', async () => {
  const { execFileSync } = await import('node:child_process')
  const cwd = path.join(root, 'branch-project')
  fs.mkdirSync(cwd)
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git('init', '-b', 'trunk')
  fs.writeFileSync(path.join(cwd, 'sample.txt'), 'initial\n')
  git('add', 'sample.txt')
  git(
    '-c',
    'user.email=fixture@example.test',
    '-c',
    'user.name=fixture',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'fixture',
  )
  const s = setup('branch', [user('检查测试')], cwd)
  const invoke = api({
    codexRoot: path.dirname(s.filePath),
    sessionLauncher: async () => ({ sessionId: 'test', launched: true, autoSent: true }),
  })
  const opts = { agent: 'codex', sessionId: 'branch' }
  const c = await invoke('capsule', opts)
  fs.writeFileSync(path.join(cwd, 'sample.txt'), 'staged-content\n')
  git('add', 'sample.txt')
  assert.equal((await invoke('launch', { ticket: c.ticket, cwd, markdown: c.markdown })).status, 409)
  const changed = await invoke('capsule', opts)
  assert.match(changed.markdown, /staged-content/)
  assert.equal(
    (await invoke('launch', { ticket: changed.ticket, cwd, markdown: changed.markdown })).autoSent,
    true,
  )
  const h = (await invoke('sessions')).history[0]
  git('switch', '-c', 'branch-test')
  fs.appendFileSync(s.filePath, JSON.stringify(user('后续需求')) + '\n')
  assert.match((await invoke('capsule', { ...opts, historyId: h.id })).error, /分支/)
})
