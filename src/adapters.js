import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  discoverSessions,
  estimateTokens,
  chooseSession,
  finalizeSignals,
  normalizeTitlePreview,
  sanitizeText,
} from './parsers.js'

const QUOTA_ERROR_RE =
  /(?:429|rate[_ -]?limit|quota[_ -]?exceeded|usage[_ -]?limit|too many requests|resource_exhausted)/i

export const BUILTIN_ADAPTER_META = [
  { id: 'codex', label: 'Codex', color: '#10b981', kind: 'builtin' },
  { id: 'claude-code', label: 'Claude Code', color: '#d97757', kind: 'builtin' },
  { id: 'antigravity', label: 'Antigravity', color: '#8b5cf6', kind: 'builtin' },
  { id: 'gemini', label: 'Gemini', color: '#3b82f6', kind: 'builtin' },
]

export const DEFAULT_CUSTOM_ADAPTERS_PATH = path.join(os.homedir(), '.dsh', 'agent-takeover-adapters.json')

function expandHome(p) {
  if (!p || typeof p !== 'string') return ''
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

function getByPath(obj, dottedPath) {
  if (!obj || !dottedPath) return undefined
  const parts = String(dottedPath).split('.')
  let cur = obj
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = cur[part]
  }
  return cur
}

function extractTextValue(val) {
  if (typeof val === 'string') return val
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object') {
          return item.text || item.content || item.value || ''
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (val && typeof val === 'object') {
    return val.text || val.content || val.message || ''
  }
  return ''
}

function normalizeRole(rawRole) {
  const r = String(rawRole || '').toLowerCase()
  if (r === 'user' || r === 'human') return 'user'
  if (r === 'assistant' || r === 'model' || r === 'ai' || r === 'bot') return 'assistant'
  if (r.includes('tool')) return 'tool_result'
  if (r === 'error' || r === 'system') return r
  return 'assistant'
}

function walkMatchingFiles(rootDir, matcher, maxDepth = 5, results = []) {
  if (!rootDir || !fs.existsSync(rootDir) || maxDepth < 0) return results
  let entries
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return results
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.sessions') continue
    const full = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      walkMatchingFiles(full, matcher, maxDepth - 1, results)
    } else if (entry.isFile() && matcher(entry.name, full)) {
      results.push(full)
    }
  }
  return results
}

function globToRegex(glob) {
  if (!glob || glob === '*') return /.*/i
  const escaped = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i')
}

export function parseDeclarativeSession(filePath, adapter) {
  const format = adapter.format || 'jsonl'
  const stat = fs.statSync(filePath)
  const roleField = adapter.roleField || 'role'
  const contentField = adapter.contentField || 'content'
  const cwdField = adapter.cwdField || 'cwd'
  const sessionIdField = adapter.sessionIdField || 'sessionId'
  const branchField = adapter.branchField || 'gitBranch'
  const messagesField = adapter.messagesField || 'messages'

  let sessionId = path.basename(filePath, path.extname(filePath))
  let cwd = adapter.defaultCwd || ''
  let gitBranch = ''
  let rawBytes = stat.size
  let quotaHit = false
  let malformedLines = 0
  const turns = []
  const touchedFiles = new Set()

  if (format === 'markdown-dir') {
    sessionId = path.basename(filePath)
    const files = fs.readdirSync(filePath).filter((f) => f.endsWith('.md'))
    rawBytes = 0
    for (const f of files.sort()) {
      const full = path.join(filePath, f)
      const content = fs.readFileSync(full, 'utf8')
      rawBytes += Buffer.byteLength(content, 'utf8')
      if (!cwd) {
        const pathMatch = content.match(/(\/(?:Users|home|workspace)[^\s`'")]+)/)
        if (pathMatch) cwd = pathMatch[1]
      }
      turns.push({
        index: turns.length + 1,
        role: f.toLowerCase().includes('task') ? 'user' : 'assistant',
        text: sanitizeText(content, Infinity),
        isError: false,
      })
    }
  } else if (format === 'json') {
    const raw = fs.readFileSync(filePath, 'utf8')
    rawBytes = Buffer.byteLength(raw, 'utf8')
    const data = JSON.parse(raw)
    sessionId = String(getByPath(data, sessionIdField) || data.id || sessionId)
    cwd = String(getByPath(data, cwdField) || data.workspace || cwd)
    gitBranch = String(getByPath(data, branchField) || data.branch || '')
    const messages = Array.isArray(data)
      ? data
      : Array.isArray(getByPath(data, messagesField))
        ? getByPath(data, messagesField)
        : []
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue
      const text = sanitizeText(
        extractTextValue(getByPath(msg, contentField) ?? msg.text ?? msg.parts),
        Infinity,
      )
      if (!text) continue
      const role = normalizeRole(getByPath(msg, roleField) ?? msg.type)
      if (QUOTA_ERROR_RE.test(text)) quotaHit = true
      turns.push({
        index: turns.length + 1,
        role,
        text,
        isError: role === 'error' || Boolean(msg.isError || msg.is_error),
      })
    }
  } else {
    // Default: jsonl
    const raw = fs.readFileSync(filePath, 'utf8')
    rawBytes = Buffer.byteLength(raw, 'utf8')
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let obj
      try {
        obj = JSON.parse(trimmed)
      } catch {
        malformedLines += 1
        continue
      }
      if (!cwd) {
        const foundCwd = getByPath(obj, cwdField) || obj.cwd || obj.workspace
        if (typeof foundCwd === 'string' && foundCwd) cwd = foundCwd
      }
      if (!gitBranch) {
        const foundBranch = getByPath(obj, branchField) || obj.gitBranch || obj.branch
        if (typeof foundBranch === 'string' && foundBranch) gitBranch = foundBranch
      }
      const foundId = getByPath(obj, sessionIdField) || obj.sessionId
      if (typeof foundId === 'string' && foundId) sessionId = foundId

      const text = sanitizeText(
        extractTextValue(getByPath(obj, contentField) ?? obj.message?.content ?? obj.text),
        Infinity,
      )
      if (!text) continue
      const role = normalizeRole(getByPath(obj, roleField) ?? obj.message?.role ?? obj.type)
      if (QUOTA_ERROR_RE.test(text)) quotaHit = true
      const fp = obj.file_path || obj.path
      if (typeof fp === 'string' && fp.length < 240) touchedFiles.add(fp)
      turns.push({
        index: turns.length + 1,
        role,
        text,
        isError: role === 'error' || Boolean(obj.isError || obj.is_error),
      })
    }
  }

  const firstUser = turns.find((t) => t.role === 'user' && t.text.trim())
  const preview = normalizeTitlePreview(firstUser?.text || turns[0]?.text || sessionId)
  const lastTurn = turns[turns.length - 1]
  const interruptedMidTurn = Boolean(quotaHit || (lastTurn && (lastTurn.role === 'user' || lastTurn.isError)))

  return {
    agent: adapter.id,
    sessionId,
    filePath,
    cwd,
    gitBranch,
    updatedAt: stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    rawBytes,
    estimatedRawTokens: estimateTokens(rawBytes),
    turnCount: turns.length,
    malformedLines,
    quotaHit,
    interruptedMidTurn,
    latestPlan: [],
    touchedFiles: [...touchedFiles],
    turns,
    preview,
  }
}

function createDeclarativeAdapter(def) {
  const id = String(def.id || '')
    .trim()
    .toLowerCase()
  if (!id) throw new Error('Custom adapter requires a non-empty id')
  const format = def.format || 'jsonl'
  const roots = (Array.isArray(def.roots) ? def.roots : [def.root]).filter(Boolean).map(expandHome)
  const fileRegex = globToRegex(
    def.filePattern || (format === 'json' ? '*.json' : format === 'jsonl' ? '*.jsonl' : '*'),
  )

  return {
    id,
    label: def.label || id,
    color: def.color || '#06b6d4',
    kind: 'custom',
    format,
    roots,
    discover() {
      const sessions = []
      for (const root of roots) {
        if (!root || !fs.existsSync(root)) continue
        if (format === 'markdown-dir') {
          let entries = []
          try {
            entries = fs.readdirSync(root, { withFileTypes: true })
          } catch {
            continue
          }
          for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) continue
            const dirPath = path.join(root, entry.name)
            try {
              const parsed = parseDeclarativeSession(dirPath, { ...def, id, format })
              if (parsed.turnCount > 0) sessions.push(parsed)
            } catch {
              // Skip unreadable directory
            }
          }
        } else {
          const files = walkMatchingFiles(root, (name) => fileRegex.test(name), def.maxDepth ?? 5)
          for (const filePath of files) {
            try {
              const parsed = parseDeclarativeSession(filePath, { ...def, id, format })
              if (parsed.turnCount > 0) sessions.push(parsed)
            } catch {
              // Skip malformed file
            }
          }
        }
      }
      return sessions
    },
  }
}

export function loadCustomAdapterConfigs(options = {}) {
  const defs = []
  if (Array.isArray(options.customAdapters)) {
    defs.push(...options.customAdapters)
  }

  const filePath =
    options.customAdaptersPath || process.env.DSH_TAKEOVER_ADAPTERS || DEFAULT_CUSTOM_ADAPTERS_PATH

  if (filePath && fs.existsSync(filePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.adapters) ? raw.adapters : []
      defs.push(...list)
    } catch {
      // Ignore malformed user adapter config so built-in discovery still works
    }
  }
  return defs
}

export function createAdapterRegistry(options = {}) {
  const customMap = new Map()

  for (const def of loadCustomAdapterConfigs(options)) {
    try {
      const adapter =
        typeof def.discover === 'function' ? { kind: 'custom', ...def } : createDeclarativeAdapter(def)
      customMap.set(adapter.id, adapter)
    } catch {
      // Skip invalid adapter definition
    }
  }

  function register(def) {
    const adapter =
      typeof def.discover === 'function' ? { kind: 'custom', ...def } : createDeclarativeAdapter(def)
    customMap.set(adapter.id, adapter)
    return adapter
  }

  function list() {
    const customList = [...customMap.values()].map((a) => ({
      id: a.id,
      label: a.label || a.id,
      color: a.color || '#06b6d4',
      kind: 'custom',
      format: a.format || 'function',
    }))
    return [...BUILTIN_ADAPTER_META, ...customList]
  }

  function discoverAll(queryOptions = {}) {
    const mergedOpts = { ...options, ...queryOptions }
    const requestedAgent = mergedOpts.agent || 'all'
    const limit = typeof mergedOpts.limit === 'number' ? mergedOpts.limit : 60
    const targetCwd = mergedOpts.cwd || ''

    const builtinIds = new Set(BUILTIN_ADAPTER_META.map((a) => a.id))
    const collected = []

    if (requestedAgent === 'all' || builtinIds.has(requestedAgent)) {
      collected.push(
        ...discoverSessions({
          ...mergedOpts,
          agent: requestedAgent,
          cwd: targetCwd,
          limit: Math.max(limit, 80),
        }),
      )
    }

    for (const adapter of customMap.values()) {
      if (requestedAgent !== 'all' && requestedAgent !== adapter.id) continue
      try {
        const items = adapter.discover(mergedOpts) || []
        for (const item of items) {
          collected.push({ ...item, agent: item.agent || adapter.id })
        }
      } catch {
        // Isolate custom adapter failures
      }
    }

    // Deduplicate by agent:sessionId keeping freshest/richest
    const dedup = new Map()
    for (const s of collected) {
      const key = `${s.agent}:${s.sessionId}`
      const prev = dedup.get(key)
      const sTime = s.mtimeMs || Date.parse(s.updatedAt || 0) || 0
      const pTime = prev ? prev.mtimeMs || Date.parse(prev.updatedAt || 0) || 0 : -1
      if (!prev || s.turnCount > prev.turnCount || (s.turnCount === prev.turnCount && sTime > pTime)) {
        dedup.set(key, s)
      }
    }

    const sorted = [...dedup.values()].sort((a, b) => {
      if (targetCwd) {
        const aMatch = a.cwd && (a.cwd === targetCwd || a.cwd.startsWith(targetCwd + path.sep)) ? 1 : 0
        const bMatch = b.cwd && (b.cwd === targetCwd || b.cwd.startsWith(targetCwd + path.sep)) ? 1 : 0
        if (aMatch !== bMatch) return bMatch - aMatch
      }
      const aTime = a.mtimeMs || Date.parse(a.updatedAt || 0) || 0
      const bTime = b.mtimeMs || Date.parse(b.updatedAt || 0) || 0
      return bTime - aTime
    })

    return sorted.slice(0, limit).map(finalizeSignals)
  }

  function findSession(queryOptions = {}) {
    const mergedOpts = { ...options, ...queryOptions }
    const requestedAgent = mergedOpts.agent || 'all'
    return chooseSession(
      discoverAll({ ...mergedOpts, agent: requestedAgent, limit: 10000 }),
      mergedOpts.sessionId,
    )
  }

  return {
    register,
    list,
    discoverAll,
    findSession,
  }
}
