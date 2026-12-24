import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { buildHandoffCapsule, recallFromSession } from '../src/capsule.js'
import { apply } from '../src/index.js'
import {
  discoverSessions,
  encodeClaudeCwd,
  parseAntigravityConversation,
  parseClaudeSession,
  parseCodexSession,
  parseGeminiSession,
} from '../src/parsers.js'
import { createTakeoverHandler } from '../src/server.js'

process.env.DSH_TAKEOVER_HISTORY_FILE='off'
process.env.DSH_TAKEOVER_RECEIPT_FILE='off'
process.env.DSH_TAKEOVER_CACHE_FILE='off'
process.env.DSH_TAKEOVER_ADAPTERS='/nonexistent-test-adapters'
function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeCodexFixture(rootDir, filename, lines) {
  const dir = path.join(rootDir, '2026', '12', '21')
  fs.mkdirSync(dir, { recursive: true })
  const filePath = path.join(dir, filename)
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8')
  return filePath
}

test('parses Codex JSONL with malformed tail line, encrypted reasoning redaction, and quota detection', () => {
  const tmp = makeTempDir('dsh-takeover-codex-')
  const bigNoise = 'A'.repeat(60000)
  const filePath = writeCodexFixture(tmp, 'rollout-2026-12-21T10-00-00-abc123.jsonl', [
    JSON.stringify({
      type: 'session_meta',
      payload: { id: 'codex-abc123', cwd: '/tmp/demo-repo', git: { branch: 'feat/oauth' } },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/tmp/demo-repo</cwd>\n</environment_context>' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Implement OAuth PKCE flow and fix failing unit tests.' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'reasoning', encrypted_content: 'ZXZlcnl0aGluZy1lbmNyeXB0ZWQ='.repeat(20) },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'apply_patch',
        arguments: JSON.stringify({ file_path: 'src/oauth.ts', patch: '*** Update File: src/oauth.ts' }),
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_1',
        output: JSON.stringify([
          { type: 'input_text', text: `PASS 12 tests\n${bigNoise}\nAssertionError: expected 200 got 401` },
        ]),
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'error', message: '429 usage_limit_reached: quota exhausted' },
    }),
    '{"type":"response_item","payload":{"truncated_tail":', // malformed crash tail
  ])

  const parsed = parseCodexSession(filePath)
  assert.equal(parsed.agent, 'codex')
  assert.equal(parsed.sessionId, 'codex-abc123')
  assert.equal(parsed.cwd, '/tmp/demo-repo')
  assert.equal(parsed.gitBranch, 'feat/oauth')
  assert.equal(parsed.malformedLines, 1)
  assert.equal(parsed.quotaHit, true)
  assert.ok(parsed.touchedFiles.includes('src/oauth.ts'))
  // Encrypted reasoning should not appear as a turn.
  assert.equal(parsed.turns.some((t) => t.text.includes('ZXZlcnl0aGluZy')), false)
  // Large base64-like noise should be omitted rather than bloating inline text.
  assert.equal(parsed.turns.some((t) => t.text.includes('[encoded blob omitted]')), true)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('parses Claude Code project JSONL and skips meta/snapshot records', () => {
  const tmp = makeTempDir('dsh-takeover-claude-')
  const projectDir = path.join(tmp, encodeClaudeCwd('/tmp/my-app'))
  fs.mkdirSync(projectDir, { recursive: true })
  const filePath = path.join(projectDir, 'sess-claude-99.jsonl')
  fs.writeFileSync(
    filePath,
    [
      JSON.stringify({ type: 'file-history-snapshot', isMeta: true, snapshot: {} }),
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-claude-99',
        cwd: '/tmp/my-app',
        gitBranch: 'main',
        message: { role: 'user', content: 'Refactor Spring Boot Redis lock timeout.' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-claude-99',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Updated RedisLockService.java to use Redisson watchdog.' },
            { type: 'tool_use', name: 'Edit', input: { file_path: 'src/RedisLockService.java' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-claude-99',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'mvn test failed: NullPointerException' }],
        },
      }),
    ].join('\n'),
    'utf8',
  )

  const parsed = parseClaudeSession(filePath)
  assert.equal(parsed.agent, 'claude-code')
  assert.equal(parsed.sessionId, 'sess-claude-99')
  assert.equal(parsed.cwd, '/tmp/my-app')
  assert.equal(parsed.turnCount, 4)
  assert.ok(parsed.touchedFiles.includes('src/RedisLockService.java'))
  assert.equal(parsed.turns.filter((t) => t.isError).length, 1)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('builds compact Handoff Capsule grounded in live git state with >90% token savings and source-linked recall', () => {
  const repoDir = makeTempDir('dsh-takeover-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' })
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const version = 1\n', 'utf8')
  execFileSync('git', ['add', 'app.js'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  // Create live uncommitted edit + untracked file
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const version = 2\n', 'utf8')
  fs.writeFileSync(path.join(repoDir, 'todo.md'), '- finish auth tests\n', 'utf8')

  const codexRoot = makeTempDir('dsh-takeover-sessions-')
  const fillerLog = 'INFO running integration suite line...\n'.repeat(4000)
  const filePath = writeCodexFixture(codexRoot, 'rollout-2026-12-21T12-00-00-live1.jsonl', [
    JSON.stringify({
      type: 'session_meta',
      payload: { id: 'codex-live1', cwd: repoDir, git: { branch: 'main' } },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Bump app.js version to 2 and add auth integration tests.' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_test',
        output: `${fillerLog}AssertionError: token_expiry check failed at auth.test.js:42`,
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Bumped app.js to version 2; next step is fixing token_expiry in auth.test.js.' }],
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'error', message: 'rate_limit_exceeded: 429 Too Many Requests' },
    }),
  ])

  const sessions = discoverSessions({ agent: 'codex', cwd: repoDir, codexRoot })
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].filePath, filePath)

  const capsule = buildHandoffCapsule(sessions[0], { cwd: repoDir })
  assert.ok(capsule.savingsPct >= 90, `expected >= 90% token savings, got ${capsule.savingsPct}%`)
  assert.match(capsule.markdown, /M app\.js/)
  assert.match(capsule.markdown, /\?\? todo\.md/)
  assert.match(capsule.markdown, /version = 2/)
  assert.match(capsule.markdown, /DETECTED/)
  assert.match(capsule.markdown, /takeover_recall/)

  const recalled = recallFromSession(sessions[0], { query: 'token_expiry' })
  assert.ok(recalled.returned >= 1)
  assert.match(recalled.turns[0].text, /token_expiry/)

  fs.rmSync(repoDir, { recursive: true, force: true })
  fs.rmSync(codexRoot, { recursive: true, force: true })
})

test('registers takeover_list, takeover_resume, and takeover_recall tools on Cordis context', async () => {
  const registered = []
  const fakeCtx = {
    tools: {
      register(tool) {
        registered.push(tool)
      },
    },
  }

  const codexRoot = makeTempDir('dsh-takeover-plugin-')
  writeCodexFixture(codexRoot, 'rollout-2026-12-21T13-00-00-plug1.jsonl', [
    JSON.stringify({ type: 'session_meta', payload: { id: 'codex-plug1', cwd: '/tmp/ws' } }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix webhook retry bug' }] },
    }),
  ])

  await apply(fakeCtx, { codexRoot, claudeRoots: [] })
  assert.deepEqual(
    registered.map((t) => t.name),
    ['takeover_list', 'takeover_resume', 'takeover_recall'],
  )

  const listOut = await registered[0].execute({ agent: 'codex', cwd: '/tmp/ws' })
  assert.match(listOut, /codex-plug1/)

  const resumeOut = await registered[1].execute({ agent: 'codex', session_id: 'codex-plug1', cwd: '/tmp/ws' })
  assert.match(resumeOut, /Fix webhook retry bug/)

  const recallOut = await registered[2].execute({ session_id: 'codex-plug1', query: 'webhook' })
  assert.match(recallOut, /Fix webhook retry bug/)

  fs.rmSync(codexRoot, { recursive: true, force: true })
})

test('v0.2 preserves mid-session constraints, update_plan checklist, milestone index, and detail presets', () => {
  const codexRoot = makeTempDir('dsh-takeover-v02-')
  const filePath = writeCodexFixture(codexRoot, 'rollout-2026-12-21T14-00-00-v02.jsonl', [
    JSON.stringify({
      type: 'session_meta',
      payload: { id: 'codex-v02', cwd: '/tmp/sspOffer', git: { branch: 'feat/rag' } },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Optimize RAG retrieval pipeline in sspOffer.' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'update_plan',
        arguments: JSON.stringify({
          explanation: 'Track RAG optimization progress',
          plan: [
            { step: 'Add hybrid BM25 + vector recall', status: 'completed' },
            { step: 'Wire reranker threshold to 0.65', status: 'in_progress' },
            { step: 'Add streaming SSE endpoint test', status: 'pending' },
          ],
        }),
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Constraint: keep Spring Boot 3 compatibility and do NOT drop Redis cache.' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Updated HybridRetriever.java while keeping Redis cache intact.' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '继续' }],
      },
    }),
  ])

  const parsed = parseCodexSession(filePath)
  assert.ok(Array.isArray(parsed.latestPlan))
  assert.equal(parsed.latestPlan.length, 3)

  const standard = buildHandoffCapsule(parsed, { cwd: '/tmp/nonexistent-dir', detail: 'standard' })
  // Mid-session constraint preserved; trivial "继续" filtered out of the constraints timeline.
  assert.match(standard.markdown, /keep Spring Boot 3 compatibility/)
  assert.doesNotMatch(standard.markdown, /\[Turn \d+\]\s*继续/)
  // Active Task Plan checklist rendered with [x], [/], [ ].
  assert.match(standard.markdown, /\[x\] Add hybrid BM25 \+ vector recall/)
  assert.match(standard.markdown, /\[\/\] Wire reranker threshold to 0\.65/)
  assert.match(standard.markdown, /\[ \] Add streaming SSE endpoint test/)
  // Session Milestone Index table rendered.
  assert.match(standard.markdown, /## 6\. Session Milestone Index/)
  assert.match(standard.markdown, /\| Turns \| Topic \/ User Intent \|/)

  const compact = buildHandoffCapsule(parsed, { cwd: '/tmp/nonexistent-dir', detail: 'compact' })
  const deep = buildHandoffCapsule(parsed, { cwd: '/tmp/nonexistent-dir', detail: 'deep' })
  assert.equal(compact.detail, 'compact')
  assert.equal(deep.detail, 'deep')

  fs.rmSync(codexRoot, { recursive: true, force: true })
})

test('v0.3 parses Gemini CLI and Antigravity sessions with task.md checklist and deduplication', () => {
  const geminiTmp = makeTempDir('dsh-takeover-gemini-')
  const chatsDir = path.join(geminiTmp, 'proj_hash_1', 'chats')
  fs.mkdirSync(chatsDir, { recursive: true })
  const geminiFile = path.join(chatsDir, 'session-2026-12-21-g1.json')
  fs.writeFileSync(
    geminiFile,
    JSON.stringify({
      sessionId: 'gemini-sess-01',
      cwd: '/tmp/sspOffer',
      messages: [
        { role: 'user', parts: [{ text: 'Add OpenTelemetry tracing to Spring Gateway.' }] },
        {
          role: 'model',
          parts: [
            { text: 'internal hidden thought', thought: true },
            { text: 'Added OTel starter to pom.xml.' },
            { functionCall: { name: 'write_file', args: { file_path: 'pom.xml' } } },
          ],
        },
        { type: 'error', message: '429 RESOURCE_EXHAUSTED: quota exceeded' },
      ],
    }),
    'utf8',
  )

  const parsedGemini = parseGeminiSession(geminiFile)
  assert.equal(parsedGemini.agent, 'gemini')
  assert.equal(parsedGemini.sessionId, 'gemini-sess-01')
  assert.equal(parsedGemini.quotaHit, true)
  assert.ok(parsedGemini.touchedFiles.includes('pom.xml'))
  assert.equal(parsedGemini.turns.some((t) => t.text.includes('internal hidden thought')), false)

  const agyCliBrain = makeTempDir('dsh-takeover-agy-cli-')
  const agyAppBrain = makeTempDir('dsh-takeover-agy-app-')
  const convId = 'agy-conv-uuid-42'
  const convDir = path.join(agyAppBrain, convId)
  fs.mkdirSync(convDir, { recursive: true })
  fs.writeFileSync(
    path.join(convDir, 'task.md'),
    [
      '# Migrate Auth Service to JWT',
      '- [x] Implement JWKS key rotation',
      '- [/] Update Spring Security filter chain',
      '- [ ] Add refresh token revocation tests',
    ].join('\n'),
    'utf8',
  )
  fs.writeFileSync(
    path.join(convDir, 'implementation_plan.md'),
    'Target repo: /Users/alvin/workspace/sspOffer\nUse RS256 signing.',
    'utf8',
  )
  // Duplicate ID in CLI root should be deduplicated by discoverSessions
  fs.mkdirSync(path.join(agyCliBrain, convId), { recursive: true })
  fs.writeFileSync(
    path.join(agyCliBrain, convId, 'transcript.jsonl'),
    JSON.stringify({ role: 'user', content: 'Continue JWT migration in sspOffer' }) + '\n',
    'utf8',
  )

  const parsedAgy = parseAntigravityConversation(convDir)
  assert.equal(parsedAgy.agent, 'antigravity')
  assert.equal(parsedAgy.latestPlan.length, 3)
  assert.equal(parsedAgy.latestPlan[0].status, 'completed')
  assert.equal(parsedAgy.latestPlan[1].status, 'in_progress')
  assert.equal(parsedAgy.latestPlan[2].status, 'pending')

  const discovered = discoverSessions({
    agent: 'all',
    codexRoot: '/tmp/nonexistent-codex',
    claudeRoots: [],
    geminiTmpRoot: geminiTmp,
    antigravityRoots: [agyAppBrain, agyCliBrain],
  })
  assert.equal(discovered.filter((s) => s.agent === 'gemini').length, 1)
  assert.equal(discovered.filter((s) => s.agent === 'antigravity').length, 1)

  fs.rmSync(geminiTmp, { recursive: true, force: true })
  fs.rmSync(agyCliBrain, { recursive: true, force: true })
  fs.rmSync(agyAppBrain, { recursive: true, force: true })
})

test('v0.3 supports user supplements, pinned source turns, custom next steps, and confirmation UI HTTP API', async () => {
  const { Readable } = await import('node:stream')
  const codexRoot = makeTempDir('dsh-takeover-ui-')
  writeCodexFixture(codexRoot, 'rollout-2026-12-21T15-00-00-ui1.jsonl', [
    JSON.stringify({ type: 'session_meta', payload: { id: 'codex-ui1', cwd: '/tmp/sspOffer' } }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Build RAG reranker service.' }] },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Chosen bge-reranker-v2-m3 with topK=5.' }] },
    }),
  ])

  const handler = createTakeoverHandler({
    cwd: '/tmp/sspOffer',
    codexRoot,
    claudeRoots: [],
    geminiTmpRoot: '/tmp/nonexistent-gemini',
    antigravityRoots: [],
  })

  const invokeHandler = async (reqPath, method = 'GET', payload = null) => {
    const bodyStr = payload ? JSON.stringify(payload) : ''
    const req = Readable.from(bodyStr ? [Buffer.from(bodyStr, 'utf8')] : [])
    req.url = reqPath
    req.method = method
    req.headers = { host: 'localhost' }

    let status = 200
    let body = ''
    const res = {
      writeHead(code) {
        status = code
      },
      end(chunk) {
        if (chunk) body += String(chunk)
      },
    }
    await handler(req, res)
    return { status, text: body }
  }

  try {
    const htmlRes = await invokeHandler('/')
    assert.equal(htmlRes.status, 200)
    assert.match(htmlRes.text, /跨端接力/)

    const listRes = await invokeHandler('/api/sessions?agent=all')
    const listJson = JSON.parse(listRes.text)
    assert.equal(listJson.sessions.length, 1)
    assert.equal(listJson.sessions[0].sessionId, 'codex-ui1')

    const recallRes = await invokeHandler('/api/recall?sessionId=codex-ui1&query=bge-reranker')
    const recallJson = JSON.parse(recallRes.text)
    assert.equal(recallJson.returned, 1)
    const pinnedTurnNum = recallJson.turns[0].turn

    const capRes = await invokeHandler('/api/capsule', 'POST', {
      agent: 'codex',
      sessionId: 'codex-ui1',
      detail: 'standard',
      supplements: ['Do NOT change Redis key prefix'],
      pinnedTurns: [pinnedTurnNum],
      customNextSteps: [{ step: 'Add reranker latency benchmark', checked: true }],
    })
    const capJson = JSON.parse(capRes.text)
    assert.match(capJson.markdown, /Do NOT change Redis key prefix/)
    assert.match(capJson.markdown, /bge-reranker-v2-m3/)
    assert.match(capJson.markdown, /Add reranker latency benchmark/)
    assert.ok(capJson.executiveSummary?.mission)

    // Multi-session merge + cross-session POST /api/recall
    writeCodexFixture(codexRoot, 'rollout-2026-12-21T16-00-00-ui2.jsonl', [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-ui2', cwd: '/tmp/sspOffer' } }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续 继续' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Wire SSE streaming endpoint for RAG.' }] },
      }),
    ])

    const multiCapRes = await invokeHandler('/api/capsule', 'POST', {
      sessions: [
        { agent: 'codex', sessionId: 'codex-ui1' },
        { agent: 'codex', sessionId: 'codex-ui2' },
      ],
      detail: 'standard',
    })
    const multiCap = JSON.parse(multiCapRes.text)
    assert.equal(multiCap.isMulti, true)
    assert.equal(multiCap.sources.length, 2)
    assert.match(multiCap.markdown, /2 Merged Sessions/)
    assert.doesNotMatch(multiCap.markdown, /继续 继续/)

    const multiRecallRes = await invokeHandler('/api/recall', 'POST', {
      sessions: [
        { agent: 'codex', sessionId: 'codex-ui1' },
        { agent: 'codex', sessionId: 'codex-ui2' },
      ],
      query: 'SSE streaming',
    })
    const multiRecall = JSON.parse(multiRecallRes.text)
    assert.equal(multiRecall.returned, 1)
    assert.equal(multiRecall.turns[0].sessionId, 'codex-ui2')
  } finally {
    fs.rmSync(codexRoot, { recursive: true, force: true })
  }
})

test('v0.5 mounts DSH host webServer prefix route and registers native sidebar.panellist + main slots', async () => {
  const { Readable } = await import('node:stream')
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)

  const codexRoot = makeTempDir('dsh-takeover-dsh-mount-')
  writeCodexFixture(codexRoot, 'rollout-2026-12-21T17-00-00-side1.jsonl', [
    JSON.stringify({ type: 'session_meta', payload: { id: 'codex-side1', cwd: '/tmp/sspOffer' } }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Verify native DSH sidebar mount.' }] },
    }),
  ])

  const registeredTools = []
  const registeredRoutes = []
  const fakeHostCtx = {
    tools: {
      register(tool) {
        registeredTools.push(tool)
      },
    },
    webServer: {
      register(route) {
        registeredRoutes.push(route)
      },
    },
    inject(deps, cb) {
      if (deps.includes('tools') || deps.includes('webServer')) cb(fakeHostCtx)
    },
  }

  try {
    await apply(fakeHostCtx, {
      codexRoot,
      claudeRoots: [],
      geminiTmpRoot: '/tmp/nonexistent-gemini',
      antigravityRoots: [],
    })

    assert.equal(registeredTools.length, 3)
    assert.equal(registeredRoutes.length, 1)
    assert.equal(registeredRoutes[0].kind, 'prefix')
    assert.equal(registeredRoutes[0].path, '/api/agent-takeover')
    assert.equal(registeredRoutes[0].auth, 'required')

    // Verify prefixed UI + API routes via the mounted webServer handler
    const invokeMounted = async (reqPath) => {
      const req = Readable.from([])
      req.url = reqPath
      req.method = 'GET'
      req.headers = { host: 'localhost' }
      let status = 200
      let body = ''
      const res = {
        writeHead(code) {
          status = code
        },
        end(chunk) {
          if (chunk) body += String(chunk)
        },
      }
      await registeredRoutes[0].handler(req, res)
      return { status, text: body }
    }

    const uiRes = await invokeMounted('/api/agent-takeover/ui')
    assert.equal(uiRes.status, 200)
    assert.match(uiRes.text, /跨端接力/)
    assert.match(uiRes.text, /API_BASE/)

    const apiRes = await invokeMounted('/api/agent-takeover/api/sessions?agent=all')
    assert.equal(apiRes.status, 200)
    const apiJson = JSON.parse(apiRes.text)
    assert.equal(apiJson.sessions[0].sessionId, 'codex-side1')

    // Verify client bundle registers sidebar.panellist + main slot with matching id/key
    const clientPkg = require('../client/index.cjs')
    assert.equal(clientPkg.PACKAGE_ID, 'dsh-agent-takeover')
    assert.equal(clientPkg.PANEL_ID, 'agent-takeover')

    const fakeReact = {
      createElement(type, props, ...children) {
        return { type, props, children }
      },
    }
    const clientMod = clientPkg.createClientModule((spec) => {
      if (spec === 'react') return fakeReact
      throw new Error(`Unexpected require: ${spec}`)
    })
    assert.deepEqual(clientMod.inject, ['slots'])

    const slotRegistrations = []
    const fakeClientCtx = {
      slots: {
        inject(_slotName, fn) {
          return fn()
        },
        register(meta, component) {
          slotRegistrations.push({ meta, component })
        },
      },
    }
    clientMod.apply(fakeClientCtx)

    const mainSlot = slotRegistrations.find((r) => r.meta.name === 'main')
    const sidebarSlot = slotRegistrations.find((r) => r.meta.name === 'sidebar.panellist')
    assert.ok(mainSlot, 'main slot must be registered')
    assert.ok(sidebarSlot, 'sidebar.panellist slot must be registered')
    assert.equal(sidebarSlot.meta.id, mainSlot.meta.key)
    assert.equal(sidebarSlot.meta.label, '跨端接力')

    const iconTree = sidebarSlot.component({ size: 20, active: true })
    assert.equal(iconTree.type, 'svg')
    assert.equal(iconTree.props.width, 20)

    const panelTree = mainSlot.component()
    assert.equal(panelTree.children[0].type, 'iframe')
    assert.equal(panelTree.children[0].props.src, '/api/agent-takeover/ui')
  } finally {
    fs.rmSync(codexRoot, { recursive: true, force: true })
  }
})

test('v0.6 supports pluggable custom adapters (ZCode/WorkBuddy), global workspace facets, Stage-2 LLM refinement, and direct DSH launch', async () => {
  const { Readable } = await import('node:stream')
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)

  const zcodeRoot = makeTempDir('dsh-takeover-zcode-')
  const alpha=path.join(zcodeRoot,'proj-alpha')
  fs.mkdirSync(alpha)
  const workbuddyRoot = makeTempDir('dsh-takeover-workbuddy-')

  // Declarative JSONL fixture for ZCode
  fs.writeFileSync(
    path.join(zcodeRoot, 'zcode-task-01.jsonl'),
    [
      JSON.stringify({ sessionId: 'zcode-01', cwd: alpha, role: 'user', content: 'Implement gRPC health probe in ZCode.' }),
      JSON.stringify({ sessionId: 'zcode-01', cwd: alpha, role: 'assistant', content: 'Added HealthServiceImpl.go and registered grpc_health_v1.' }),
    ].join('\n'),
    'utf8',
  )

  // Declarative JSON fixture for WorkBuddy
  fs.writeFileSync(
    path.join(workbuddyRoot, 'wb-session.json'),
    JSON.stringify({
      id: 'wb-77',
      workspace: '/tmp/proj-beta',
      messages: [
        { role: 'human', content: 'Refactor React table virtualization in WorkBuddy.' },
        { role: 'ai', content: 'Switched to @tanstack/react-virtual with 48px row height.' },
      ],
    }),
    'utf8',
  )

  const customAdapters = [
    { id: 'zcode', label: 'ZCode', color: '#0ea5e9', format: 'jsonl', roots: [zcodeRoot], filePattern: '*.jsonl' },
    { id: 'workbuddy', label: 'WorkBuddy', color: '#f59e0b', format: 'json', roots: [workbuddyRoot], filePattern: '*.json' },
  ]

  // Mock DSH host sessionController + mock OpenAI-compatible fetch
  const launchedCalls = []
  const fakeWorkspaceRegistry = {
    async create(path) {
      launchedCalls.push({ op: 'workspace', path })
      return { id: 'ws-test' }
    },
  }
  const fakeSessionController = {
    async create(request) {
      launchedCalls.push({ op: 'create', request })
      return { sessionId: 'dsh-live-session-99' }
    },
    async rename(request) {
      launchedCalls.push({ op: 'rename', request })
    },
    async prompt(request,signal) {
      signal.throwIfAborted()
      launchedCalls.push({ op: 'prompt', request })
      return {accepted:true}
    },
  }

  const fakeFetch = async (url, init) => {
    const reqBody = JSON.parse(init.body)
    assert.equal(reqBody.model, 'deepseek-chat')
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          model: 'deepseek-chat',
          choices: [
            {
              message: {
                content: JSON.stringify({
                  mission: 'Complete gRPC health probe integration and verify readiness checks.',
                  progress: [{ status: 'completed', text: 'Implemented HealthServiceImpl.go with grpc_health_v1.' }],
                  nextSteps: [{ step: 'Add integration test for gRPC readiness probe' }],
                  keyDecisions: ['Keep standard grpc.health.v1 protocol compatibility'],
                }),
              },
            },
          ],
        }
      },
    }
  }

  const registeredRoutes = []
  const fakeHostCtx = {
    tools: { register() {} },
    sessionController: fakeSessionController,
    webServer: {
      register(route) {
        registeredRoutes.push(route)
      },
    },
    get(name) {
      if (name === 'sessionController') return fakeSessionController
      if (name === 'workspaceRegistry') return fakeWorkspaceRegistry
      if (name === 'webServer') return fakeHostCtx.webServer
      return undefined
    },
    inject(deps, cb) {
      if (deps.includes('webServer') || deps.includes('sessionController')) cb(fakeHostCtx)
    },
  }

  const invokeMounted = async (reqPath, method = 'GET', payload = null) => {
    const bodyStr = payload ? JSON.stringify(payload) : ''
    const req = Readable.from(bodyStr ? [Buffer.from(bodyStr, 'utf8')] : [])
    req.url = reqPath
    req.method = method
    req.headers = { host: 'localhost' }
    let status = 200
    let body = ''
    const res = {
      writeHead(code) {
        status = code
      },
      end(chunk) {
        if (chunk) body += String(chunk)
      },
    }
    await registeredRoutes[0].handler(req, res)
    return { status, text: body }
  }

  try {
    await apply(fakeHostCtx, {
      codexRoot: '/tmp/nonexistent-codex',
      claudeRoots: [],
      geminiTmpRoot: '/tmp/nonexistent-gemini',
      antigravityRoots: [],
      customAdapters,
      fetchImpl: fakeFetch,
    })

    // 1. Adapters endpoint lists built-ins + ZCode + WorkBuddy
    const adaptersRes = await invokeMounted('/api/agent-takeover/api/adapters')
    const adaptersJson = JSON.parse(adaptersRes.text)
    assert.ok(adaptersJson.adapters.some((a) => a.id === 'zcode'))
    assert.ok(adaptersJson.adapters.some((a) => a.id === 'workbuddy'))

    // 2. Global scan returns both workspaces + workspace facet pills
    const listRes = await invokeMounted('/api/agent-takeover/api/sessions')
    const listJson = JSON.parse(listRes.text)
    assert.equal(listJson.sessions.length, 2)
    assert.equal(listJson.workspaces.length, 2)
    assert.ok(listJson.workspaces.some((w) => w.name === 'proj-alpha'))
    assert.ok(listJson.workspaces.some((w) => w.name === 'proj-beta'))

    // 3. Two-stage custom LLM refinement merges crisp brief while keeping Stage-1 grounding
    const capRes = await invokeMounted('/api/agent-takeover/api/capsule', 'POST', {
      sessions: [{ agent: 'zcode', sessionId: 'zcode-01' }],
      detail: 'standard',
      refineMode: 'custom',
      customModel: {
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        apiKey: 'test-key',
      },
    })
    const capJson = JSON.parse(capRes.text)
    assert.equal(capJson.refinement.applied, true)
    assert.equal(capJson.refinement.model, 'deepseek-chat')
    assert.match(capJson.executiveSummary.mission, /gRPC health probe/)
    assert.match(capJson.markdown, /## 0\. AI-Refined Handoff Brief/)
    assert.match(capJson.markdown, /takeover_recall/)

    // 4. Direct launch creates DSH session & prompts immediately
    const launchRes = await invokeMounted('/api/agent-takeover/api/launch', 'POST', {
      cwd: alpha,
      title: 'gRPC health probe',
      ticket:capJson.ticket,
      markdown: capJson.markdown,
      autoSend: true,
    })
    const launchJson = JSON.parse(launchRes.text)
    assert.equal(launchJson.launched, true)
    assert.equal(launchJson.sessionId, 'dsh-live-session-99')
    assert.equal(launchJson.autoSent, true)
    assert.deepEqual(
      launchedCalls.map((c) => c.op),
      ['workspace', 'create', 'rename', 'prompt'],
    )
    assert.equal(launchedCalls[1].request.workspaceId, 'ws-test')
    assert.equal(launchedCalls[2].request.title, 'gRPC health probe')
    assert.equal(launchedCalls[3].request.sessionId, 'dsh-live-session-99')
    assert.equal(launchedCalls[3].request.mode, 'queue')
    assert.equal(launchedCalls[3].request.content[0].type, 'text')
    assert.equal(launchedCalls[3].request.content[0].text, capJson.markdown)

    // 4.1 The launch records a receipt and the mounted handler tracks session events.
    const receiptRes = await invokeMounted('/api/agent-takeover/api/receipts')
    const receiptJson = JSON.parse(receiptRes.text)
    assert.equal(receiptJson.receipts.length, 1)
    assert.equal(receiptJson.receipts[0].status, 'admitted')
    assert.equal(receiptJson.receipts[0].targetSessionId, 'dsh-live-session-99')
    assert.ok(receiptJson.receipts[0].historyId)
    registeredRoutes[0].handler.onSessionEvent('dsh-live-session-99', {
      type: 'turn/start',
      seq: 1,
      time: Date.now(),
      data: { turn: 1 },
    })
    const runningRes = await invokeMounted('/api/agent-takeover/api/receipts')
    const runningJson = JSON.parse(runningRes.text)
    assert.equal(runningJson.receipts[0].status, 'running')
    assert.equal(runningJson.receipts[0].historyId, receiptJson.receipts[0].historyId)

    // 5. Client bridge opens the created session and switches back to main chat panel
    const clientPkg = require('../client/index.cjs')
    const clientEvents = []
    const clientBridgeRes = await clientPkg.handleLaunchOnClient(
      {
        uiWorkspace: {
          openSession(id) {
            clientEvents.push(['openSession', id])
          },
        },
        layout: {
          selectPanel(panel) {
            clientEvents.push(['selectPanel', panel])
          },
        },
      },
      { sessionId: 'dsh-live-session-99', autoSent: true, markdown: capJson.markdown },
    )
    assert.equal(clientBridgeRes.ok, true)
    assert.equal(clientBridgeRes.switchedToChat, true)
    assert.deepEqual(clientEvents, [
      ['openSession', 'dsh-live-session-99'],
      ['selectPanel', null],
    ])
  } finally {
    fs.rmSync(zcodeRoot, { recursive: true, force: true })
    fs.rmSync(workbuddyRoot, { recursive: true, force: true })
  }
})

test('v0.7 enforces rule-based redaction, structured side-effect/failure-recovery tool trajectory, Truth Hierarchy, and frustration-triggered recall rules', async () => {
  const { createToolDefinitions } = await import('../src/index.js')
  const { redactSensitiveText } = await import('../src/capsule.js')

  // 1. Deterministic redaction
  const redacted = redactSensitiveText(
    'Use sk-proj-1234567890abcdef123456 and email dev@example.com with card 6222021234567890123 and password=supersecret',
  )
  assert.doesNotMatch(redacted, /sk-proj-/)
  assert.doesNotMatch(redacted, /dev@example\.com/)
  assert.doesNotMatch(redacted, /6222021234567890123/)
  assert.doesNotMatch(redacted, /supersecret/)
  assert.match(redacted, /\[REDACTED_KEY\]/)
  assert.match(redacted, /\[REDACTED_EMAIL\]/)
  assert.match(redacted, /\[REDACTED_ID\]/)

  // 2. Structured tool trajectory filters read-only query noise and keeps side-effects + failure-recovery chains
  const syntheticSession = {
    agent: 'codex',
    sessionId: 'codex-v07-gov',
    cwd: '/tmp/nonexistent-v07',
    gitBranch: 'feat/memory-gov',
    turnCount: 6,
    estimatedRawTokens: 120000,
    quotaHit: false,
    updatedAt: '2026-12-21T16:30:00.000Z',
    preview: 'Harden auth middleware',
    touchedFiles: ['src/auth.js'],
    latestPlan: [],
    turns: [
      { index: 1, role: 'user', text: 'Harden auth middleware; contact alice@corp.com, token sk-live-9876543210abcdef' },
      { index: 2, role: 'tool', toolName: 'read_file', isError: false, text: 'read src/auth.js (pure query noise)' },
      { index: 3, role: 'tool', toolName: 'bash', isError: true, text: 'npm test failed: ECONNREFUSED on port 6379' },
      { index: 4, role: 'tool', toolName: 'apply_patch', isError: false, text: 'switched test Redis client to mock in src/auth.test.js' },
      { index: 5, role: 'assistant', text: 'Fixed test Redis mock and verified auth middleware.' },
    ],
  }

  const capsule = buildHandoffCapsule(syntheticSession, { cwd: '/tmp/nonexistent-v07', detail: 'standard' })
  assert.doesNotMatch(capsule.markdown, /alice@corp\.com/)
  assert.doesNotMatch(capsule.markdown, /sk-live-9876543210abcdef/)
  assert.ok(capsule.toolTrajectory.length >= 2)
  assert.equal(capsule.toolTrajectory.some((t) => t.tool === 'read_file'), false)
  assert.equal(capsule.toolTrajectory.some((t) => t.tool === 'bash' && t.ok === false), true)
  assert.equal(capsule.toolTrajectory.some((t) => t.tool === 'apply_patch' && t.recovery === true), false)
  assert.match(capsule.markdown, /Key Tool Trajectory/)
  assert.doesNotMatch(capsule.markdown, /RECOVERED/)
  assert.match(capsule.markdown, /Truth Hierarchy/)
  assert.ok(capsule.savingsPct <= 99.9)

  // 3. Frustration-triggered takeover_recall description
  const tools = createToolDefinitions({ codexRoot: '/tmp/nonexistent', claudeRoots: [] })
  const recallTool = tools.find((t) => t.name === 'takeover_recall')
  assert.match(recallTool.description, /Do NOT call/)
  assert.match(recallTool.description, /before giving up or falling back/)
})

test('v0.8 supports persistent mtime+size disk cache, AGENTS.md/CLAUDE.md pass-through, skill detection, and project lesson cards', async () => {
  const { Readable } = await import('node:stream')
  const { clearParserCache, getParserCacheStats } = await import('../src/parsers.js')

  const wsDir = makeTempDir('dsh-takeover-v08-ws-')
  const codexRoot = makeTempDir('dsh-takeover-v08-codex-')
  const cacheDir = makeTempDir('dsh-takeover-v08-cache-')
  const cacheFile = path.join(cacheDir, 'parser-cache.json')
  const prevCacheEnv = process.env.DSH_TAKEOVER_CACHE_FILE

  try {
    process.env.DSH_TAKEOVER_CACHE_FILE = cacheFile
    clearParserCache({ memoryOnly: false })

    // 1. Write workspace instruction files (AGENTS.md & CLAUDE.md)
    fs.writeFileSync(
      path.join(wsDir, 'AGENTS.md'),
      '# Workspace Rules\nAlways run npm test before committing and keep zero runtime dependencies.\n',
      'utf8',
    )
    fs.writeFileSync(
      path.join(wsDir, 'CLAUDE.md'),
      'Use ESM modules only.\n',
      'utf8',
    )

    // 2. Write a Codex session mentioning Skills
    const sessionFile = writeCodexFixture(codexRoot, 'rollout-2026-12-21T18-00-00-v08.jsonl', [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'codex-v08', cwd: wsDir, git: { branch: 'feat/v08' } },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '安装 anti-defensive-writing skill 并使用 TypeSafe 技能检查代码' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'read_file',
          arguments: JSON.stringify({ file_path: '/Users/alvin/.codex/skills/paper-polish/SKILL.md' }),
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Loaded skills and finished initial check.' }],
        },
      }),
    ])

    // 3. Verify mtime+size persistent disk cache: miss -> memory clear -> disk hit -> file edit -> miss
    const first = parseCodexSession(sessionFile)
    assert.equal(first.sessionId, 'codex-v08')
    const afterFirst = getParserCacheStats()
    assert.equal(afterFirst.misses, 1)
    assert.ok(fs.existsSync(cacheFile), 'persistent cache file should be flushed to disk')

    clearParserCache({ memoryOnly: true })
    const second = parseCodexSession(sessionFile)
    assert.equal(second.sessionId, 'codex-v08')
    const afterSecond = getParserCacheStats()
    assert.equal(afterSecond.diskHits, 1, 'cold memory restart should hit persistent disk cache')

    fs.appendFileSync(
      sessionFile,
      '\n' +
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Keep Redis cache prefix untouched.' }],
          },
        }),
      'utf8',
    )
    const third = parseCodexSession(sessionFile)
    const afterThird = getParserCacheStats()
    assert.equal(afterThird.misses, 1, 'modified file size/mtime should invalidate cache')

    // 4. Verify AGENTS.md / CLAUDE.md pass-through and detectedSkills in capsule
    const cap1 = buildHandoffCapsule(third, { cwd: wsDir, detail: 'standard' })
    assert.ok(cap1.projectInstructions.some((p) => p.file === 'AGENTS.md'))
    assert.ok(cap1.projectInstructions.some((p) => p.file === 'CLAUDE.md'))
    assert.match(cap1.markdown, /Project Instructions \(AGENTS\.md \/ CLAUDE\.md\)/)
    assert.match(cap1.markdown, /zero runtime dependencies/)
    assert.ok(cap1.detectedSkills.includes('anti-defensive-writing'))
    assert.ok(cap1.detectedSkills.includes('TypeSafe'))
    assert.ok(cap1.detectedSkills.includes('paper-polish'))
    assert.match(cap1.markdown, /Detected Skills Used/)

    // 5. Verify POST /api/lessons saves .dsh/takeover-lessons.md and auto-mounts into next capsule
    const handler = createTakeoverHandler({
      cwd: wsDir,
      codexRoot,
      claudeRoots: [],
      geminiTmpRoot: '/tmp/nonexistent-gemini',
      antigravityRoots: [],
    })
    const bodyStr = JSON.stringify({
      cwd: wsDir,
      title: 'v0.8 handoff lesson',
      lessons: ['Avoid touching Redis key prefix during migration', 'Always run npm test before pack'],
      sourceSession: 'codex:codex-v08',
      skills: cap1.detectedSkills,
    })
    const req = Readable.from([Buffer.from(bodyStr, 'utf8')])
    req.url = '/api/lessons'
    req.method = 'POST'
    req.headers = { host: 'localhost' }
    let status = 200
    let body = ''
    const res = {
      writeHead(code) {
        status = code
      },
      end(chunk) {
        if (chunk) body += String(chunk)
      },
    }
    await handler(req, res)
    assert.equal(status, 200)
    const saved = JSON.parse(body)
    assert.equal(saved.saved, true)
    assert.equal(saved.addedCount, 2)
    assert.ok(fs.existsSync(path.join(wsDir, '.dsh', 'takeover-lessons.md')))

    const cap2 = buildHandoffCapsule(third, { cwd: wsDir, detail: 'standard' })
    assert.ok(cap2.projectLessons?.content)
    assert.match(cap2.markdown, /Project Lesson Cards \(\.dsh\/takeover-lessons\.md\)/)
    assert.match(cap2.markdown, /Avoid touching Redis key prefix/)
  } finally {
    if (prevCacheEnv === undefined) delete process.env.DSH_TAKEOVER_CACHE_FILE
    else process.env.DSH_TAKEOVER_CACHE_FILE = prevCacheEnv
    clearParserCache({ memoryOnly: false })
    fs.rmSync(wsDir, { recursive: true, force: true })
    fs.rmSync(codexRoot, { recursive: true, force: true })
    fs.rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('v1.0.2 unwraps Codex JSON command envelopes and falls back cleanly for truncated metadata-only errors', () => {
  const truncatedEnvelopeSession = {
    agent: 'codex',
    sessionId: 'codex-v102-trunc',
    cwd: '/tmp/nonexistent-v102',
    gitBranch: 'main',
    turnCount: 2,
    estimatedRawTokens: 12000,
    quotaHit: false,
    updatedAt: '2026-12-21T19:00:00.000Z',
    preview: 'Fix build failure',
    touchedFiles: [],
    latestPlan: [],
    turns: [
      { index: 1, role: 'user', text: 'Fix build failure in project.' },
      {
        index: 2,
        role: 'tool',
        toolName: 'exec_command',
        isError: true,
        text: 'Script completed Wall time 4.4 seconds Output: {"chunk_id":"24bf0b","wall_time_seconds":1.342121208,"exit_code":1,"original_token_count":91 ... [truncated 246 chars]',
      },
    ],
  }

  const capTrunc = buildHandoffCapsule(truncatedEnvelopeSession, { cwd: '/tmp/nonexistent-v102' })
  const stepTrunc = capTrunc.nextSteps[0]?.step || ''
  assert.doesNotMatch(stepTrunc, /Script completed|chunk_id|wall_time_seconds|original_token_count|\[truncated/i)
  assert.match(stepTrunc, /排查并修复最近一次命令或测试报错/)

  const completeEnvelopeSession = {
    ...truncatedEnvelopeSession,
    sessionId: 'codex-v102-full',
    turns: [
      { index: 1, role: 'user', text: 'Fix build failure in project.' },
      {
        index: 2,
        role: 'tool',
        toolName: 'exec_command',
        isError: true,
        text: 'Script completed Wall time 4.4 seconds Output: {"chunk_id":"24bf0b","wall_time_seconds":1.34,"exit_code":1,"original_token_count":91,"output":"AssertionError: expected 200 got 500"}',
      },
    ],
  }

  const capFull = buildHandoffCapsule(completeEnvelopeSession, { cwd: '/tmp/nonexistent-v102' })
  const stepFull = capFull.nextSteps[0]?.step || ''
  assert.doesNotMatch(stepFull, /Script completed|chunk_id|wall_time_seconds|\[truncated/i)
  assert.match(stepFull, /AssertionError: expected 200 got 500/)
})


