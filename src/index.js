import { redactSensitiveText as mask } from './privacy.js'
import { randomUUID } from 'node:crypto'
import { createAdapterRegistry } from './adapters.js'
import { buildHandoffCapsule, buildMultiSessionCapsule, recallFromSession } from './capsule.js'
import { refineCapsule } from './refiner.js'
import { createTakeoverHandler, DEFAULT_MOUNT_PATH } from './server.js'

export const name = 'agent-takeover'
export const inject = []

function resolveSessionCwd(argsCwd, exec) {
  return argsCwd || exec?.agent?.session?.header?.cwd || process.cwd()
}

function formatSessionList(sessions) {
  if (!sessions.length) {
    return 'No local agent sessions found.'
  }
  const lines = [
    '| Agent | Session ID | Turns | Raw Tokens | Quota Hit | Updated | Preview |',
    '| :--- | :--- | ---: | ---: | :--- | :--- | :--- |',
  ]
  for (const s of sessions) {
    const preview = mask(s.preview || '')
      .replace(/\|/g, '\\|')
      .replace(/\n/g, ' ')
      .slice(0, 64)
    lines.push(
      `| ${s.agent} | \`${s.sessionId}\` | ${s.turnCount} | ~${s.estimatedRawTokens.toLocaleString()} | ${s.quotaHit ? 'YES' : 'no'} | ${s.updatedAt.slice(0, 16)} | ${preview} |`,
    )
  }
  return lines.join('\n')
}

function formatRecallResult(result) {
  if (!result.turns.length) {
    return `No matching turns found in ${result.agent} session \`${result.sessionId}\`.`
  }
  const header = `Recalled ${result.returned} of ${result.totalMatches} matching turn(s) from ${result.agent} session \`${result.sessionId}\`:`
  const body = result.turns
    .map(
      (t) =>
        `### Turn ${t.turn} ${t.nextOffset != null ? '[next offset ' + t.nextOffset + ']' : ''} (${t.role}${t.tool ? ` / ${t.tool}` : ''}${t.isError ? ' [ERROR]' : ''})\n${t.text}`,
    )
    .join('\n\n')
  return `${header}\n\n${body}`
}

async function launchViaSessionController(
  controller,
  { cwd, title, markdown, autoSend, existingId, requestId },
  workspaceRegistry,
  readBaseline,
) {
  if (!controller || typeof controller.create !== 'function') {
    return { launched: false, mode: 'unavailable' }
  }

  let workspaceId
  if (!existingId && workspaceRegistry && typeof workspaceRegistry.create === 'function' && cwd) {
    try {
      const workspace = await workspaceRegistry.create(cwd)
      workspaceId = workspace?.id
    } catch {
      // Directory may be gone; fall back to cwd-only creation.
    }
  }

  const created = existingId || (await controller.create(workspaceId ? { workspaceId } : cwd ? { cwd } : {}))
  const sessionId =
    typeof created === 'string' ? created : created?.id || created?.sessionId || created?.session?.id || ''

  if (!existingId && sessionId && title && typeof controller.rename === 'function') {
    try {
      await controller.rename({ sessionId, title })
    } catch {
      // Renaming is cosmetic; keep the launched session.
    }
  }

  let baselineSeq
  if (sessionId && typeof readBaseline === 'function') {
    try {
      baselineSeq = await readBaseline(sessionId)
    } catch {
      // Baseline is best-effort; a new session can safely start from -1.
    }
  }
  if (!Number.isFinite(baselineSeq) && !existingId) baselineSeq = -1

  let autoSent = false
  if (autoSend && markdown && sessionId && typeof controller.prompt === 'function') {
    try {
      const result = await controller.prompt(
        {
          requestId: requestId || `takeover-${randomUUID()}`,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: markdown }],
        },
        new AbortController().signal,
      )
      autoSent = result?.accepted === true
    } catch {
      autoSent = false
    }
  }

  return {
    launched: Boolean(sessionId),
    mode: 'host-session',
    sessionId,
    autoSent,
    ...(Number.isFinite(baselineSeq) ? { baselineSeq } : {}),
  }
}

export function createToolDefinitions(config = {}) {
  const registry = config.registry || createAdapterRegistry(config)

  return [
    {
      name: 'takeover_list',
      description:
        'List recent local sessions across Codex, Claude Code, Antigravity, Gemini CLI, and any configured custom agent adapters so DeepSeek Harness can take over an interrupted or quota-exhausted task.',
      parameters: {
        agent: {
          type: 'string',
          description:
            'Filter by source agent id (e.g. "all", "codex", "claude-code", "antigravity", "gemini", or a custom adapter id).',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace path used to prioritize matching sessions.',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of sessions to return (default: 20).',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const sessions = registry.discoverAll({
          agent: args?.agent || 'all',
          cwd: args?.cwd || '',
          limit: typeof args?.limit === 'number' ? Math.max(1, Math.min(60, args.limit)) : 20,
        })
        return formatSessionList(sessions)
      },
    },
    {
      name: 'takeover_resume',
      description:
        'Generate a compact, source-linked Execution Handoff Capsule for one or multiple local agent sessions, grounded in live git state with optional user supplements, pinned source turns, and optional Stage-2 LLM refinement.',
      parameters: {
        agent: {
          type: 'string',
          description: 'Source agent id: "all" (default) or a specific adapter id.',
        },
        session_id: {
          type: 'string',
          description:
            'Optional single session ID (or substring). Omit to take over the most recent matching session.',
        },
        session_ids: {
          type: 'array',
          description:
            'Optional array of multiple session IDs to merge into a single unified Handoff Capsule.',
        },
        cwd: {
          type: 'string',
          description: 'Workspace to inspect. For a multi-project merge choose one source workspace.',
        },
        task_type: { type: 'string', description: 'auto, general, code, research, career, data or design' },
        detail: {
          type: 'string',
          description:
            'Capsule detail preset: "compact" (~800-1.2k tok), "standard" (default, ~1.8k-3.5k tok), or "deep" (~4k-7k tok).',
        },
        refine_mode: {
          type: 'string',
          description:
            'Optional Stage-2 refinement mode: "local" (default, deterministic), "host", or "custom".',
        },
        supplements: {
          type: 'array',
          description: 'Optional list of user-confirmed supplementary instructions or corrections to append.',
        },
        pinned_turns: {
          type: 'array',
          description:
            '1-based turn numbers or objects with agent, sessionId, turn and optional offset. Pins are redacted excerpts.',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const cwd = resolveSessionCwd(args?.cwd, exec)
        const capsuleOpts = {
          cwd,
          taskType: args?.task_type,
          detail: args?.detail || 'standard',
          supplements: Array.isArray(args?.supplements) ? args.supplements : [],
          pinnedTurns: Array.isArray(args?.pinned_turns) ? args.pinned_turns : [],
        }

        let capsule
        if (Array.isArray(args?.session_ids) && args.session_ids.length) {
          const found = []
          for (const id of args.session_ids) {
            const s = registry.findSession({
              agent: args?.agent || 'all',
              sessionId: String(id),
              cwd,
            })
            if (s) found.push(s)
          }
          if (!found.length) {
            return 'No matching sessions found for the provided session_ids.'
          }
          const paths = new Set(found.map((s) => s.cwd).filter(Boolean))
          if (paths.size > 1 && !paths.has(args?.cwd)) return '请用 cwd 指定一个来源项目为目标工作区。'
          capsule = buildMultiSessionCapsule(found, { ...capsuleOpts, cwd: args?.cwd || found[0].cwd || cwd })
        } else {
          const session = registry.findSession({
            agent: args?.agent || 'all',
            sessionId: args?.session_id,
            cwd,
          })
          if (!session) {
            return 'No matching local agent session found to take over.'
          }
          capsule = buildHandoffCapsule(session, { ...capsuleOpts, cwd: args?.cwd || session.cwd || cwd })
        }

        const refined = await refineCapsule(capsule, {
          refineMode: args?.refine_mode || config.refineMode || 'local',
          customModel: config.customModel,
          hostCompleter: config.hostCompleter,
        })
        return refined.markdown
      },
    },
    {
      name: 'takeover_recall',
      description:
        'Retrieve paginated redacted original text from a source local agent session by intent keyword or turn range. Call ONLY when: (1) a build/test/tool fails unexpectedly and you need prior failure-recovery context; (2) an earlier design decision, constraint, or parameter is ambiguous; (3) the user reports an issue recurring from the prior session; (4) you need verbatim code/traces from a milestone range; or (5) before giving up or falling back. Do NOT call during normal succeeding execution or when live workspace files/git diff already answer the question. Write concise intent + keyword queries rather than copying user prose.',
      parameters: {
        session_id: {
          type: 'string',
          required: true,
          description: 'Source session ID (from takeover_list or takeover_resume).',
        },
        agent: {
          type: 'string',
          description: 'Source agent id: "all" (default) or a specific adapter id.',
        },
        query: {
          type: 'string',
          description: 'Case-insensitive keyword to search across turns and tool outputs.',
        },
        offset: {
          type: 'number',
          description: 'Character offset for a long turn. Set start_turn=end_turn for the same record.',
        },
        skip: { type: 'number', description: 'Skip this many matching turns.' },
        start_turn: {
          type: 'number',
          description: '1-based start turn index (inclusive).',
        },
        end_turn: {
          type: 'number',
          description: '1-based end turn index (inclusive).',
        },
        limit: {
          type: 'number',
          description: 'Maximum turns to return (default: 10).',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const cwd = resolveSessionCwd(undefined, exec)
        const session = registry.findSession({
          agent: args?.agent || 'all',
          sessionId: args?.session_id,
          cwd,
        })
        if (!session) {
          return `Session \`${args?.session_id || ''}\` was not found.`
        }
        const recalled = recallFromSession(session, {
          query: args?.query || '',
          offset: args?.offset,
          skip: args?.skip,
          startTurn: typeof args?.start_turn === 'number' ? args.start_turn : undefined,
          endTurn: typeof args?.end_turn === 'number' ? args.end_turn : undefined,
          limit: typeof args?.limit === 'number' ? Math.max(1, Math.min(25, args.limit)) : 10,
        })
        return formatRecallResult(recalled)
      },
    },
  ]
}

async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools')
    if (typeof mod.defineTool === 'function') return mod.defineTool
  } catch {
    // Allow standalone testing outside a DSH host runtime.
  }
  return (def) => def
}

function sessionReadSignal() {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(5000)
    }
  } catch {
    // Fall through to a non-expiring signal.
  }
  return new AbortController().signal
}

const eventRecord = (record) => record?.event || record

/**
 * Adapt the Host Session Controller across the 0.2.x (`inspect`) and 0.2.3+
 * (`events`) read surfaces. Returns events strictly after `afterSeq`.
 */
export function createDshSessionAccess(getController) {
  const currentController = () =>
    typeof getController === 'function' ? getController() : undefined

  async function viaInspect(controller, sessionId) {
    const info = await controller.inspect(sessionId, sessionReadSignal())
    return Array.isArray(info?.events) ? info.events : []
  }

  async function readBaseline(sessionId) {
    const controller = currentController()
    if (!controller || !sessionId) return undefined
    try {
      if (typeof controller.events === 'function') {
        const page = await controller.events(
          { address: { kind: 'session', sessionId }, maxMessages: 1 },
          sessionReadSignal(),
        )
        return Number.isFinite(page?.cursor) ? page.cursor : -1
      }
      if (typeof controller.inspect === 'function') {
        const events = await viaInspect(controller, sessionId)
        const seqs = events.map((event) => Number(event?.seq)).filter(Number.isFinite)
        return seqs.length ? Math.max(...seqs) : -1
      }
    } catch {
      // Callers fall back to a new-session baseline or disable reconciliation.
    }
    return undefined
  }

  async function readSessionEvents(sessionId, afterSeq = -1) {
    const controller = currentController()
    if (!controller || !sessionId) return null
    const after = Number.isFinite(afterSeq) ? afterSeq : -1
    try {
      if (typeof controller.events === 'function') {
        let beforeSeq
        const collected = []
        for (let pageNo = 0; pageNo < 10; pageNo++) {
          const page = await controller.events(
            {
              address: { kind: 'session', sessionId },
              maxMessages: 200,
              ...(beforeSeq === undefined ? {} : { beforeSeq }),
            },
            sessionReadSignal(),
          )
          const records = Array.isArray(page?.records) ? page.records : []
          const events = records
            .map(eventRecord)
            .filter((event) => event && Number.isFinite(Number(event.seq)))
          if (!events.length) break
          collected.unshift(...events)
          const oldest = Math.min(...events.map((event) => Number(event.seq)))
          if (!page?.hasMore || oldest <= after) break
          beforeSeq = oldest
        }
        return collected
          .filter((event) => Number(event.seq) > after)
          .sort((a, b) => Number(a.seq) - Number(b.seq))
      }
      if (typeof controller.inspect === 'function') {
        const events = await viaInspect(controller, sessionId)
        return events
          .filter((event) => event && Number.isFinite(Number(event.seq)) && Number(event.seq) > after)
          .sort((a, b) => Number(a.seq) - Number(b.seq))
      }
    } catch {
      // Keep the last known receipt state when a session is temporarily unreadable.
    }
    return null
  }

  return { readBaseline, readSessionEvents }
}

export function mountWebRoutes(ctx, config = {}) {
  const mountPath = config.mountPath || DEFAULT_MOUNT_PATH
  const registry = config.registry || createAdapterRegistry(config)
  const getSessionController = () =>
    typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
  let activeSessionController = getSessionController() || null

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['sessionController'], (subCtx) => {
      activeSessionController = subCtx?.sessionController || activeSessionController
    })
  }

  const getWorkspaceRegistry = () =>
    typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined
  const sessionAccess = createDshSessionAccess(
    () => activeSessionController || getSessionController(),
  )

  const sessionLauncher = async (payload) => {
    const ctrl = activeSessionController || getSessionController()
    return launchViaSessionController(
      ctrl,
      payload,
      getWorkspaceRegistry(),
      sessionAccess.readBaseline,
    )
  }

  const handler = createTakeoverHandler({
    ...config,
    registry,
    basePath: mountPath,
    sessionLauncher,
    readSessionEvents: sessionAccess.readSessionEvents,
    canLaunch: () => typeof (activeSessionController || getSessionController())?.prompt === 'function',
  })

  if (typeof ctx?.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const sessionId = session?.id || session?.header?.id
      if (sessionId) handler.onSessionEvent?.(sessionId, event)
    })
  }

  const registerOn = (targetCtx) => {
    if (!targetCtx?.webServer || typeof targetCtx.webServer.register !== 'function') return
    return targetCtx.webServer.register({
      kind: 'prefix',
      path: mountPath,
      auth: 'required',
      handler,
    })
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['webServer'], (subCtx) => registerOn(subCtx))
  } else {
    registerOn(ctx)
  }
}

export async function apply(ctx, config = {}) {
  const registry = config.registry || createAdapterRegistry(config)
  const sharedConfig = { ...config, registry }
  const defineTool = await loadDefineTool()
  const definitions = createToolDefinitions(sharedConfig)

  const registerToolsOn = (targetCtx) => {
    if (!targetCtx?.tools || typeof targetCtx.tools.register !== 'function') return
    for (const def of definitions) {
      targetCtx.tools.register(defineTool(def))
    }
  }

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['tools'], (subCtx) => registerToolsOn(subCtx))
  } else {
    registerToolsOn(ctx)
  }

  mountWebRoutes(ctx, sharedConfig)
}
