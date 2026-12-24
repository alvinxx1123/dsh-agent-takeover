import { randomUUID } from 'node:crypto'
import { describeSession, taskTypes } from './context.js'
import { checkpoint, createHistory, deltaSession, digest, sourceKey } from './history.js'
import { redactSensitiveText as mask } from './privacy.js'
import { inspectGitWorkspace, inspectProjectInstructions, readProjectLessons } from './capsule.js'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAdapterRegistry } from './adapters.js'
import { buildMultiSessionCapsule, recallFromSessions, saveProjectLesson } from './capsule.js'
import { refineCapsule, refinementFields } from './refiner.js'
import { createReceiptTracker } from './receipts.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const UI_HTML_PATH = path.resolve(__dirname, '../ui/index.html')

export const DEFAULT_MOUNT_PATH = '/api/agent-takeover'

function normalizeBasePath(basePath) {
  if (!basePath || basePath === '/') return ''
  const trimmed = String(basePath).replace(/\/+$/, '')
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

function stripBasePath(pathname, basePath) {
  if (!basePath) return pathname
  if (pathname === basePath) return '/'
  if (pathname.startsWith(`${basePath}/`)) {
    return pathname.slice(basePath.length) || '/'
  }
  return pathname
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > 2 * 1024 * 1024) {
        reject(new Error('Payload too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw ? JSON.parse(raw) : {})
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function resolveRequestedSessions(registry, body, defaultCwd) {
  const targets =
    Array.isArray(body.sessions) && body.sessions.length
      ? body.sessions
      : [{ agent: body.agent || 'all', sessionId: body.sessionId }]

  if (Array.isArray(body.sessions) && !body.sessions.length) throw new Error('请先选择会话')
  const resolved = []
  const seen = new Set()
  const pool =
    targets.length > 1 && typeof registry.discoverAll === 'function'
      ? registry.discoverAll({ agent: 'all', limit: 10000 })
      : null
  for (const item of targets) {
    const found =
      pool && item.agent && item.agent !== 'all'
        ? pool.find((s) => s.agent === item.agent && s.sessionId === item.sessionId)
        : registry.findSession({
            agent: item?.agent || 'all',
            sessionId: item?.sessionId,
            cwd: body.cwd || defaultCwd || '',
          })
    if (!found || (body.sessions && (!item.sessionId || item.sessionId !== found.sessionId)))
      throw new Error('找不到选中的完整来源，请重新扫描')
    if (found && !seen.has(`${found.agent}:${found.sessionId}`)) {
      seen.add(`${found.agent}:${found.sessionId}`)
      resolved.push(found)
    }
  }
  return resolved
}

function buildWorkspaceFacets(summary) {
  const map = new Map()
  for (const s of summary) {
    const wsPath = (s.cwd || '').trim()
    if (!wsPath) continue
    const existing = map.get(wsPath)
    if (existing) {
      existing.count += 1
    } else {
      const name = wsPath.split('/').filter(Boolean).pop() || wsPath
      map.set(wsPath, { name, path: wsPath, count: 1 })
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

export function createTakeoverHandler(options = {}) {
  const defaultCwd = options.cwd || ''
  const basePath = normalizeBasePath(options.basePath || '')
  const registry = options.registry || createAdapterRegistry(options)

  const history = createHistory(options.historyFile)
  const receipts = createReceiptTracker({
    file: options.receiptFile,
    readSessionEvents: options.readSessionEvents,
    firstStepTimeoutMs: options.receiptTimeouts?.firstStepTimeoutMs,
    idleTimeoutMs: options.receiptTimeouts?.idleTimeoutMs,
  })
  const tickets = new Map()
  const updating = new Set()
  const canLaunch = () =>
    typeof options.sessionLauncher === 'function' && (!options.canLaunch || options.canLaunch())
  function snapshot(cwd) {
    const git = inspectGitWorkspace(cwd, 5000)
    const instructions = inspectProjectInstructions(cwd)
    const lessons = readProjectLessons(cwd)
    return { git, instructions, lessons, stamp: digest([git, instructions, lessons]) }
  }
  const handler = async (req, res) => {
    try {
      const host = req.headers.host || 'localhost'
      const url = new URL(req.url || '/', `http://${host}`)
      const routePath = stripBasePath(url.pathname, basePath)

      if (req.method === 'POST' && req.headers.origin && new URL(req.headers.origin).host !== host) {
        return sendJson(res, 403, { error: '来源不匹配' })
      }
      if (req.method === 'GET' && ['/ui.js', '/ui.css'].includes(routePath)) {
        res.writeHead(200, {
          'Content-Type': routePath.endsWith('js')
            ? 'text/javascript; charset=utf-8'
            : 'text/css; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(fs.readFileSync(path.join(__dirname, '../ui', routePath.slice(1))))
        return
      }
      if (req.method === 'POST' && routePath === '/api/history/clear') {
        if ([...tickets.values()].some((t) => t.busy)) throw new Error('任务正在派发，稍后重试')
        history.clear()
        receipts.clear()
        tickets.clear()
        return sendJson(res, 200, { ok: true })
      }
      if (req.method === 'GET' && routePath === '/api/receipts') {
        await receipts.refresh()
        return sendJson(res, 200, { receipts: receipts.views(), now: Date.now() })
      }
      if (
        req.method === 'GET' &&
        (routePath === '/' || routePath === '/index.html' || routePath === '/ui' || routePath === '/ui/')
      ) {
        const html = fs.readFileSync(UI_HTML_PATH, 'utf8').replaceAll('__BASE__', basePath)
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(html)
        return
      }

      if (req.method === 'GET' && routePath === '/api/adapters') {
        sendJson(res, 200, { adapters: registry.list() })
        return
      }

      if (req.method === 'GET' && routePath === '/api/sessions') {
        const agent = url.searchParams.get('agent') || 'all'
        // Global scan by default: only prioritize a workspace if explicitly passed.
        const cwd = url.searchParams.get('cwd') || ''
        const limit = Math.min(250, Math.max(1, Number(url.searchParams.get('limit') || 200)))
        const sessions = registry.discoverAll({ agent, cwd, limit })
        const adapters = registry.list()

        const summary = sessions.map((s) => {
          const turns = Array.isArray(s.turns) ? s.turns : []
          const effectiveTurns = turns.length
            ? turns.filter((t) => t.role === 'user' || t.role === 'assistant').length
            : s.turnCount || 0
          let rawBytes = Number(s.rawBytes) || 0
          if (!rawBytes && s.filePath) {
            try {
              rawBytes = fs.statSync(s.filePath).size
            } catch {
              rawBytes = 0
            }
          }
          if (!rawBytes && s.estimatedRawTokens) {
            rawBytes = s.estimatedRawTokens * 4
          }
          return {
            agent: s.agent,
            sessionId: s.sessionId,
            cwd: s.cwd,
            gitBranch: s.gitBranch,
            turnCount: s.turnCount,
            effectiveTurns,
            rawBytes,
            estimatedRawTokens: s.estimatedRawTokens,
            quotaHit: s.quotaHit,
            interruptedMidTurn: Boolean(s.interruptedMidTurn),
            planCount: s.latestPlan?.length || 0,
            updatedAt: s.updatedAt,
            preview: mask(s.preview),
            ...describeSession(s),
            state: s.state,
            hadQuota: s.hadQuota,
            nextStep: mask(s.latestPlan?.find((p) => !['completed', 'done'].includes(p.status))?.step || ''),
          }
        })

        const counts = { all: summary.length }
        for (const a of adapters) {
          counts[a.id] = summary.filter((s) => s.agent === a.id).length
        }

        await receipts.refresh()
        sendJson(res, 200, {
          defaultCwd,
          adapters,
          supportedAgents: adapters.map((a) => a.id),
          workspaces: buildWorkspaceFacets(summary),
          counts,
          quotaHits: summary.filter((s) => s.quotaHit).length,
          canDirectLaunch: canLaunch(),
          taskTypes,
          history: history.list(),
          receipts: receipts.views(),
          sessions: summary,
        })
        return
      }

      if (req.method === 'POST' && routePath === '/api/capsule') {
        const body = await readJsonBody(req)
        const resolved = resolveRequestedSessions(registry, body, defaultCwd)
        if (!resolved.length) {
          sendJson(res, 404, { error: 'Session not found' })
          return
        }
        const dirs = [...new Set(resolved.map((s) => s.cwd).filter(Boolean))]
        const cwd = body.cwd || (dirs.length === 1 ? dirs[0] : dirs.length ? null : defaultCwd)
        if (!cwd || (dirs.length && !dirs.includes(cwd))) throw new Error('请明确选择一个来源工作区')
        const previous = body.historyId ? history.list().find((h) => h.id === body.historyId) : null
        if (body.historyId && (!previous || resolved.length !== 1))
          throw new Error('增量接力需要匹配单条历史记录')
        if (previous && history.list().find((h) => h.sessionId === previous.sessionId)?.id !== previous.id)
          throw new Error('已有更新的接力记录，请使用最新检查点')
        const effective = previous ? [deltaSession(resolved[0], previous, cwd)] : resolved
        const workspace = snapshot(cwd)
        const { stamp } = workspace
        const stage1 = buildMultiSessionCapsule(effective, {
          workspace,
          taskType: body.taskType,
          delta: !!previous,
          pinSources: previous ? resolved : undefined,
          cwd,
          detail: body.detail || 'standard',
          supplements: Array.isArray(body.supplements) ? body.supplements : [],
          pinnedTurns: Array.isArray(body.pinnedTurns) ? body.pinnedTurns : [],
          customNextSteps: Array.isArray(body.customNextSteps) ? body.customNextSteps : undefined,
          excludedConstraintTurns: Array.isArray(body.excludedConstraintTurns)
            ? body.excludedConstraintTurns
            : [],
        })
        if (previous && previous.branch && previous.branch !== stage1.branch)
          throw new Error('分支已变化，请重新完整接力')
        const previewHash = digest(refinementFields(stage1))
        if (body.previewTicket && tickets.get(body.previewTicket)?.previewHash !== previewHash)
          return sendJson(res, 409, { error: '外发内容已变化，请重新预览后确认' })
        const capsule = await refineCapsule(stage1, {
          refineMode: body.refineMode || options.refineMode || 'local',
          customModel: body.customModel || options.customModel,
          hostCompleter: options.hostCompleter,
          fetchImpl: options.fetchImpl,
        })

        const ticket = randomUUID()
        const sources = resolved.map((s) => checkpoint(s))
        const doc = mask(capsule.markdown)
        tickets.set(ticket, {
          stamp,
          previewHash,
          cwd,
          sources,
          hash: digest(doc),
          branch: capsule.branch,
          historyId: previous?.id,
          existingId: previous?.sessionId,
          created: Date.now(),
        })
        for (const [key, item] of tickets)
          if (!item.busy && (tickets.size > 60 || Date.now() - item.created > 1800000)) tickets.delete(key)
        return sendJson(res, 200, {
          ...capsule,
          refinementPreview: refinementFields(stage1),
          markdown: doc,
          ticket,
          canDirectLaunch: canLaunch(),
          existingId: previous?.sessionId,
        })
      }

      if (req.method === 'POST' && routePath === '/api/launch') {
        const body = await readJsonBody(req)
        const item = tickets.get(body.ticket)
        const markdown = mask(String(body.markdown || ''))
        if (
          !item ||
          item.cwd !== body.cwd ||
          item.hash !== digest(markdown) ||
          Date.now() - item.created > 1800000
        )
          return sendJson(res, 409, { error: '预览已过期或内容不一致，请重新生成' })
        if (item.result) return sendJson(res, 200, item.result)
        if (item.busy) return sendJson(res, 409, { error: '当前任务正在派发' })
        if (!canLaunch())
          return sendJson(res, 200, {
            launched: false,
            autoSent: false,
            error: '宿主无法派发任务，请复制交接文档',
          })
        if (!path.isAbsolute(item.cwd) || !fs.statSync(item.cwd, { throwIfNoEntry: false })?.isDirectory())
          return sendJson(res, 409, { error: '目标目录不存在或不是绝对路径，请检查项目位置' })
        const now = resolveRequestedSessions(registry, { sessions: item.sources }, defaultCwd).map((s) =>
          checkpoint(s),
        )
        if (digest(now) !== digest(item.sources) || snapshot(item.cwd).stamp !== item.stamp)
          return sendJson(res, 409, { error: '来源或工作区发生变化，请重新生成并核对' })
        if (
          item.historyId &&
          history.list().find((h) => h.sessionId === item.existingId)?.id !== item.historyId
        )
          return sendJson(res, 409, { error: '历史已变化，请刷新后重新接力' })
        if (item.historyId && updating.has(item.historyId))
          return sendJson(res, 409, { error: '同一检查点已有增量任务正在派发' })
        if (item.historyId) updating.add(item.historyId)
        item.busy = true
        try {
          const launch = await options.sessionLauncher({
            cwd: item.cwd,
            title: mask(body.title || '跨端接力任务'),
            markdown,
            autoSend: true,
            existingId: item.existingId,
            requestId: 'takeover-' + body.ticket,
          })
          if (launch?.sessionId) item.existingId = launch.sessionId
          if (!launch?.sessionId || !launch.autoSent || !launch.launched)
            return sendJson(res, 200, {
              launched: !!item.existingId,
              sessionId: item.existingId,
              autoSent: false,
              error: item.existingId ? '未确认入队，请检查已创建的会话后重试' : '创建失败，请重试',
            })
          item.result = { ...launch }
          try {
            const saved = history.record({
              sessionId: launch.sessionId,
              cwd: item.cwd,
              branch: item.branch,
              sources: item.sources,
              incremental: !!item.historyId,
            })
            try {
              const receipt = receipts.admitted({
                historyId: saved?.id,
                requestId: 'takeover-' + body.ticket,
                targetSessionId: launch.sessionId,
                targetTitle: mask(body.title || '跨端接力任务'),
                cwd: item.cwd,
                sources: item.sources.map(({ agent, sessionId, count }) => ({
                  agent,
                  sessionId,
                  count,
                })),
                incremental: !!item.historyId,
                baselineSeq: launch.baselineSeq,
              })
              item.result.receiptId = receipt.id
              await receipts.refresh()
            } catch {
              item.result.warning = '任务已入队，但未能保存接力回执'
            }
          } catch {
            item.result.warning = '任务已入队，但未能保存历史'
          }
          return sendJson(res, 200, item.result)
        } finally {
          item.busy = false
          if (item.historyId) updating.delete(item.historyId)
        }
      }

      if (req.method === 'POST' && routePath === '/api/lessons') {
        const body = await readJsonBody(req)
        const targetCwd = body.cwd || defaultCwd
        if (!targetCwd) {
          sendJson(res, 400, { error: 'Missing workspace cwd for saving lesson card' })
          return
        }
        const saved = saveProjectLesson(targetCwd, {
          title: body.title || '',
          lessons: body.lessons || [],
          sourceSession: body.sourceSession || '',
          skills: Array.isArray(body.skills) ? body.skills : [],
        })
        sendJson(res, 200, saved)
        return
      }

      if (req.method === 'POST' && routePath === '/api/recall') {
        const body = await readJsonBody(req)
        const resolved = resolveRequestedSessions(registry, body, defaultCwd)
        if (!resolved.length) {
          sendJson(res, 404, { error: 'Session not found' })
          return
        }
        const recalled = recallFromSessions(resolved, {
          offset: body.offset,
          skip: body.skip,
          query: body.query || '',
          startTurn: Number.isInteger(body.startTurn) ? body.startTurn : undefined,
          endTurn: Number.isInteger(body.endTurn) ? body.endTurn : undefined,
          limit: Math.min(30, Math.max(1, Number(body.limit || 12))),
          dialogueOnly: Boolean(body.dialogueOnly),
        })
        sendJson(res, 200, recalled)
        return
      }

      if (req.method === 'GET' && routePath === '/api/recall') {
        const sessionId = url.searchParams.get('sessionId') || ''
        const agent = url.searchParams.get('agent') || 'all'
        const query = url.searchParams.get('query') || ''
        const startTurn = url.searchParams.get('startTurn')
          ? Number(url.searchParams.get('startTurn'))
          : undefined
        const endTurn = url.searchParams.get('endTurn') ? Number(url.searchParams.get('endTurn')) : undefined
        const limit = Math.min(30, Math.max(1, Number(url.searchParams.get('limit') || 12)))

        const session = registry.findSession({
          agent,
          sessionId,
          cwd: defaultCwd,
        })
        if (!session) {
          sendJson(res, 404, { error: 'Session not found' })
          return
        }
        const dialogueOnly = url.searchParams.get('dialogueOnly') === 'true'
        const recalled = recallFromSessions([session], { query, startTurn, endTurn, limit, dialogueOnly })
        sendJson(res, 200, recalled)
        return
      }

      sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      sendJson(res, 400, { error: mask(err?.message || '请求失败') })
    }
  }

  handler.onSessionEvent = (sessionId, event) => receipts.onSessionEvent(sessionId, event)
  handler.refreshReceipts = () => receipts.refresh()
  handler.getReceipts = () => receipts.views()
  handler.clearReceipts = () => receipts.clear()
  return handler
}

export function createTakeoverServer(options = {}) {
  return http.createServer(createTakeoverHandler(options))
}
