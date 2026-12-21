#!/usr/bin/env node
import { redactSensitiveText as mask } from '../src/privacy.js'
import { buildHandoffCapsule, recallFromSession } from '../src/capsule.js'
import { createAdapterRegistry } from '../src/adapters.js'
const registry = createAdapterRegistry()
import { createTakeoverServer } from '../src/server.js'

const args = process.argv.slice(2)
const cmd = args[0] || 'list'

function getFlag(name, fallback = undefined) {
  const idx = args.indexOf(`--${name}`)
  if (idx === -1 || idx + 1 >= args.length) return fallback
  return args[idx + 1]
}

const agent = getFlag('agent', 'all')
const cwd = getFlag('cwd', process.cwd())
const sessionId = getFlag('session', undefined)
const query = getFlag('query', '')
const detail = getFlag('detail', 'standard')
const limit = Number(getFlag('limit', '15'))
const port = Number(getFlag('port', '4789'))

if (cmd === 'list') {
  const sessions = registry.discoverAll({ agent, cwd, limit })
  if (!sessions.length) {
    console.log('No matching local agent sessions found.')
    process.exit(0)
  }
  for (const s of sessions) {
    console.log(
      `[${s.agent}] ${s.sessionId} | turns=${s.turnCount} | raw~${s.estimatedRawTokens}tok | quota=${s.quotaHit} | cwd=${s.cwd || '-'} | ${mask(s.preview)}`,
    )
  }
} else if (cmd === 'capsule') {
  const session = registry.findSession({ agent, sessionId, cwd })
  if (!session) {
    console.error('No matching session found.')
    process.exit(1)
  }
  const capsule = buildHandoffCapsule(session, {
    cwd: getFlag('cwd', session.cwd || cwd),
    detail,
    taskType: getFlag('task'),
  })
  console.log(capsule.markdown)
} else if (cmd === 'recall') {
  const session = registry.findSession({ agent, sessionId, cwd })
  if (!session) {
    console.error('No matching session found.')
    process.exit(1)
  }
  const startTurn = getFlag('start', undefined)
  const endTurn = getFlag('end', undefined)
  const recalled = recallFromSession(session, {
    query,
    skip: Number(getFlag('skip', 0)),
    offset: getFlag('offset') ? Number(getFlag('offset')) : undefined,
    startTurn: startTurn ? Number(startTurn) : undefined,
    endTurn: endTurn ? Number(endTurn) : undefined,
    limit,
  })
  console.log(JSON.stringify(recalled, null, 2))
} else if (cmd === 'ui') {
  const host = '127.0.0.1'
  const server = createTakeoverServer({ cwd })
  server.listen(port, host, () => {
    console.log(`dsh-agent-takeover Confirmation Panel listening on ${host}:${port}`)
    console.log(`Default workspace: ${cwd}`)
    console.log('Press Ctrl+C to stop.')
  })
} else {
  console.log(`Usage:
  dsh-takeover list [--agent all|codex|claude-code|antigravity|gemini] [--cwd <dir>] [--limit 15]
  dsh-takeover capsule [--agent all|codex|claude-code|antigravity|gemini] [--session <id>] [--cwd <dir>] [--detail compact|standard|deep] [--task code|research|career|design|data|general]
  dsh-takeover recall --session <id> [--query <keyword>] [--start <n>] [--end <n>] [--skip <n>] [--offset <n>]
  dsh-takeover ui [--port 4789] [--cwd <dir>]`)
}
