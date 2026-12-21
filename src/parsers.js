import { digest } from './history.js'
import { redactSensitiveText as mask, redact } from './privacy.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SUPPORTED_AGENTS = ['codex', 'claude-code', 'antigravity', 'gemini']

const QUOTA_ERROR_RE =
  /\b(rate[_\s-]?limit(?:_exceeded)?|usage[_\s-]?limit(?:_reached)?|insufficient[_\s-]?quota|quota[_\s-]?exceeded|too many requests|resource_exhausted|429)\b/i

const TOOL_ERROR_RE =
  /(?:exit(?:ed with)? code[:\s]+[1-9]\d*|traceback \(most recent call last\)|assertionerror:|syntaxerror:|typeerror:|referenceerror:|\bFAIL(?:ED)?\b\s+[^\n]*test|npm ERR!|BUILD FAILURE)/i

const INJECTED_USER_WRAPPER_RE =
  /^\s*<(?:environment_context|recommended_plugins|permissions instructions|collaboration_mode|skills_instructions|INSTRUCTIONS|AGENTS\.md|user_instructions|turn_aborted|command-name)\b/i

const INTERNAL_GUARDIAN_SESSION_RE =
  /^\s*The following is the Codex agent history whose request action you are assessing\./i

const TRIVIAL_CONTINUATION_RE =
  /^(?:(?:继续|好的|好|行|嗯|收到|可以|开始吧|继续吧|开始|执行|ok|okay|yes|yep|sure|go ahead|continue|proceed|do it|lgtm|please|go on)[。.!！?？,，\s]*)+$/i

const MAX_INLINE_TEXT = 1600
const SESSION_PARSE_CACHE = new Map()
const PARSER_CACHE_STATS = { memoryHits: 0, diskHits: 0, misses: 0 }
let diskCacheLoadedPath = null
let diskCacheMap = null

function resolveCacheFilePath() {
  if (process.env.DSH_TAKEOVER_CACHE_FILE === 'off') return ''
  return process.env.DSH_TAKEOVER_CACHE_FILE || path.join(os.homedir(), '.dsh', 'agent-takeover-cache.json')
}

function loadDiskCache() {
  const cacheFile = resolveCacheFilePath()
  if (!cacheFile) return null
  if (diskCacheMap && diskCacheLoadedPath === cacheFile) return diskCacheMap
  diskCacheLoadedPath = cacheFile
  diskCacheMap = new Map()
  try {
    if (fs.existsSync(cacheFile)) {
      const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      if (
        raw &&
        typeof raw === 'object' &&
        raw.version === 3 &&
        raw.entries &&
        typeof raw.entries === 'object'
      ) {
        for (const [k, v] of Object.entries(raw.entries)) {
          if (v && typeof v === 'object' && typeof v.mtimeMs === 'number' && typeof v.size === 'number') {
            diskCacheMap.set(k, v)
          }
        }
      }
    }
  } catch {
    diskCacheMap = new Map()
  }
  return diskCacheMap
}

function persistDiskCacheEntry(cacheKey, entry) {
  const cacheFile = resolveCacheFilePath()
  if (!cacheFile) return
  const map = loadDiskCache()
  if (!map) return
  map.set(cacheKey, entry)
  if (map.size > 250) {
    const oldestKey = map.keys().next().value
    if (oldestKey) map.delete(oldestKey)
  }
  if (!scanning) flushCache()
  else dirty = true
}

let scanning = false
let dirty = false
function flushCache() {
  const cacheFile = diskCacheLoadedPath
  const map = diskCacheMap
  dirty = false
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
    const entries = Object.fromEntries(map.entries())
    const tmp = cacheFile + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ version: 3, entries }), { mode: 0o600 })
    fs.renameSync(tmp, cacheFile)
  } catch {
    // Ignore read-only or sandboxed cache directory errors.
  }
}

export function getParserCacheStats() {
  return { ...PARSER_CACHE_STATS }
}

export function clearParserCache({ memoryOnly = false } = {}) {
  SESSION_PARSE_CACHE.clear()
  PARSER_CACHE_STATS.memoryHits = 0
  PARSER_CACHE_STATS.diskHits = 0
  PARSER_CACHE_STATS.misses = 0
  diskCacheMap = null
  diskCacheLoadedPath = null
  if (!memoryOnly) {
    const cacheFile = resolveCacheFilePath()
    if (cacheFile && fs.existsSync(cacheFile)) {
      try {
        fs.unlinkSync(cacheFile)
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
}

function getCachedParse(cacheKey, mtimeMs, size, parseFn) {
  const hit = SESSION_PARSE_CACHE.get(cacheKey)
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
    PARSER_CACHE_STATS.memoryHits += 1
    return hit.value
  }
  const disk = loadDiskCache()
  const diskHit = disk?.get(cacheKey)
  if (diskHit && diskHit.mtimeMs === mtimeMs && diskHit.size === size && diskHit.value) {
    PARSER_CACHE_STATS.diskHits += 1
    SESSION_PARSE_CACHE.set(cacheKey, diskHit)
    return diskHit.value
  }
  PARSER_CACHE_STATS.misses += 1
  const value = parseFn()
  value.preview = mask(value.preview)
  value.latestPlan = redact(value.latestPlan)
  for (const t of value.turns) {
    t.text = mask(t.text)
    if (t.loc) t.originalHash = t.loc.hash
  }
  finalizeSignals(value)
  const entry = { mtimeMs, size, value }
  SESSION_PARSE_CACHE.set(cacheKey, entry)
  if (SESSION_PARSE_CACHE.size > 200) {
    const oldestKey = SESSION_PARSE_CACHE.keys().next().value
    if (oldestKey) SESSION_PARSE_CACHE.delete(oldestKey)
  }
  if (value.agent !== 'gemini' || size < 2_000_000) persistDiskCacheEntry(cacheKey, entry)
  return value
}

export function normalizeTitlePreview(raw, maxLen = 140) {
  const stripped = stripAttachmentBoilerplate(raw)
    .replace(/^#+\s*Files mentioned by the user:[\s\S]*?(?=\n\n|\n[^#]|$)/i, '')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return sanitizeText(stripped, maxLen)
}

function detectInterruptedMidTurn(turns, malformedLines) {
  if (malformedLines > 0) return true
  if (!turns.length) return false
  const last = turns[turns.length - 1]
  return last.role === 'user' || last.role === 'tool_call' || last.role === 'error' || Boolean(last.isError)
}

export function estimateTokens(textOrBytes) {
  if (typeof textOrBytes === 'number') {
    return Math.max(1, Math.ceil(textOrBytes / 4))
  }
  if (!textOrBytes) return 0
  return Math.max(1, Math.ceil(Buffer.byteLength(String(textOrBytes), 'utf8') / 4))
}

export function sanitizeText(raw, maxLen = MAX_INLINE_TEXT) {
  if (!raw || typeof raw !== 'string') return ''
  let cleaned = raw
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, '[image omitted]')
    .replace(/[A-Za-z0-9+/=]{240,}/g, (chunk) =>
      maxLen === Infinity &&
      !/^(?:iVBORw0KGgo|JVBERi0|R0lGOD|UklGR|\/9j\/)/.test(chunk) &&
      /^[a-zA-Z]+$/.test(chunk)
        ? chunk
        : '[encoded blob omitted]',
    )
    .replace(/\r\n/g, '\n')
    .trim()
  if (cleaned.length > maxLen) {
    cleaned = `${cleaned.slice(0, maxLen).trimEnd()}\n... [truncated ${cleaned.length - maxLen} chars]`
  }
  return cleaned
}

export function stripAttachmentBoilerplate(text) {
  if (!text || typeof text !== 'string') return ''
  const reqMarker = text.indexOf('## My request:')
  let core = reqMarker !== -1 ? text.slice(reqMarker + '## My request:'.length) : text
  core = core.replace(/<image\s+[^>]*>/gi, '[image]').trim()
  return core
}

export function isTrivialContinuation(text) {
  if (!text || typeof text !== 'string') return true
  return TRIVIAL_CONTINUATION_RE.test(text.trim())
}

function isInjectedUserWrapper(text) {
  if (!text || typeof text !== 'string') return false
  return INJECTED_USER_WRAPPER_RE.test(text)
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const item of content) {
    if (!item || typeof item !== 'object' || item.thought) continue
    if (
      item.type === 'input_text' ||
      item.type === 'output_text' ||
      item.type === 'text' ||
      (!item.type && typeof item.text === 'string' && !item.thought)
    ) {
      if (typeof item.text === 'string' && item.text.trim()) {
        parts.push(item.text)
      }
    } else if (item.type === 'tool_result') {
      const nested = extractTextFromContent(item.content)
      if (nested) parts.push(nested)
    }
  }
  return parts.join('\n')
}

function unwrapToolOutput(output) {
  if (typeof output === 'string') {
    const trimmed = output.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) {
          const text = extractTextFromContent(parsed)
          if (text) return text
        }
      } catch {
        // Keep original string if not valid JSON array.
      }
    }
    return output
  }
  if (Array.isArray(output)) return extractTextFromContent(output)
  return JSON.stringify(output ?? '')
}

function walkFiles(rootDir, predicate, out = []) {
  if (!rootDir || !fs.existsSync(rootDir)) return out
  let entries
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(fullPath, predicate, out)
    } else if (entry.isFile() && predicate(entry.name, fullPath)) {
      out.push(fullPath)
    }
  }
  return out
}

export function resolveCodexHome(env = process.env) {
  return env.CODEX_HOME || path.join(os.homedir(), '.codex')
}

export function resolveCodexSessionsRoot(env = process.env) {
  return path.join(resolveCodexHome(env), 'sessions')
}

export function resolveCodexRoots(env = process.env) {
  const codexHome = resolveCodexHome(env)
  return [path.join(codexHome, 'sessions'), path.join(codexHome, 'archived_sessions')]
}

export function loadCodexSessionIndex(codexHome) {
  const indexMap = new Map()
  if (!codexHome) return indexMap
  const indexPath = path.join(codexHome, 'session_index.jsonl')
  if (!fs.existsSync(indexPath)) return indexMap
  try {
    const raw = fs.readFileSync(indexPath, 'utf8')
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const rec = JSON.parse(trimmed)
        const id = rec.id || rec.session_id || rec.thread_id
        const title = rec.thread_name || rec.title || rec.name
        if (id && typeof title === 'string' && title.trim()) {
          indexMap.set(String(id), title.trim())
        }
      } catch {
        // Skip malformed index line
      }
    }
  } catch {
    // Ignore unreadable session_index.jsonl
  }
  return indexMap
}

export function resolveClaudeProjectsRoots(env = process.env) {
  const roots = []
  if (env.CLAUDE_CONFIG_DIRS) {
    for (const dir of env.CLAUDE_CONFIG_DIRS.split(path.delimiter).filter(Boolean)) {
      roots.push(path.join(dir, 'projects'))
    }
  }
  const primary = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
  roots.push(path.join(primary, 'projects'))
  return [...new Set(roots)]
}

export function resolveGeminiTmpRoot(env = process.env) {
  const geminiHome = env.GEMINI_HOME || path.join(os.homedir(), '.gemini')
  return path.join(geminiHome, 'tmp')
}

export function resolveAntigravityRoots(env = process.env) {
  if (env.ANTIGRAVITY_BRAIN_DIRS) {
    return env.ANTIGRAVITY_BRAIN_DIRS.split(path.delimiter).filter(Boolean)
  }
  const geminiHome = env.GEMINI_HOME || path.join(os.homedir(), '.gemini')
  return [path.join(geminiHome, 'antigravity-cli', 'brain'), path.join(geminiHome, 'antigravity', 'brain')]
}

export function encodeClaudeCwd(cwd) {
  if (!cwd) return ''
  return path.resolve(cwd).replace(/[\\/]/g, '-')
}

const LOCATION = Symbol('location')
function safeParseJsonLines(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8')
  const records = []
  let offset = 0
  let malformedLines = 0
  for (const line of raw.split('\n')) {
    const length = Buffer.byteLength(line)
    const start = offset
    offset += length + 1
    if (!line.trim()) continue
    try {
      const rec = JSON.parse(line)
      if (rec && typeof rec === 'object') {
        rec[LOCATION] = { start, length, hash: digest(line) }
        records.push(rec)
      }
    } catch {
      malformedLines += 1
    }
  }
  return { records, rawBytes: Buffer.byteLength(raw, 'utf8'), malformedLines }
}

function extractFilePathsFromArgs(argsValue) {
  const files = new Set()
  const str = typeof argsValue === 'string' ? argsValue : JSON.stringify(argsValue ?? '')
  if (!str) return files
  const pathPatterns = [
    /"(?:path|file_path|target_file|TargetFile|AbsolutePath|filename)"\s*:\s*"([^"]+)"/g,
    /\*\*\* (?:Update|Add|Delete) File:\s*([^\n\\"]+)/g,
  ]
  for (const re of pathPatterns) {
    let match
    while ((match = re.exec(str)) !== null) {
      const candidate = match[1]?.trim()
      if (candidate && !candidate.startsWith('http') && !candidate.includes('${')) {
        files.add(candidate)
      }
    }
  }
  return files
}

function parsePlanFromToolCall(toolName, rawArgs) {
  if (!toolName) return null
  const normalizedName = String(toolName).toLowerCase()
  if (normalizedName !== 'update_plan' && normalizedName !== 'todowrite') return null

  let parsed = rawArgs
  if (typeof rawArgs === 'string') {
    try {
      parsed = JSON.parse(rawArgs)
    } catch {
      return null
    }
  }
  if (!parsed || typeof parsed !== 'object') return null

  const rawItems = Array.isArray(parsed.plan)
    ? parsed.plan
    : Array.isArray(parsed.todos)
      ? parsed.todos
      : null
  if (!rawItems || !rawItems.length) return null

  const items = rawItems
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      step: String(item.step || item.content || '').trim(),
      status: String(item.status || 'pending').toLowerCase(),
    }))
    .filter((item) => item.step)

  return items.length ? items : null
}

function parseMarkdownChecklist(markdown) {
  if (!markdown || typeof markdown !== 'string') return []
  const items = []
  const re = /^\s*[-*]\s+\[([ xX/])\]\s+(.+)$/gm
  let match
  while ((match = re.exec(markdown)) !== null) {
    const marker = match[1].toLowerCase()
    const step = match[2].trim()
    if (!step) continue
    const status = marker === 'x' ? 'completed' : marker === '/' ? 'in_progress' : 'pending'
    items.push({ step, status })
  }
  return items
}

export function parseCodexSession(filePath) {
  const stat = fs.statSync(filePath)
  return getCachedParse(`codex:${filePath}`, stat.mtimeMs, stat.size, () =>
    decodeCodex(filePath, stat, safeParseJsonLines(filePath)),
  )
}

function decodeCodex(filePath, stat, { records, rawBytes, malformedLines }, full = false) {
  let loc, slot
  let sessionId = path.basename(filePath, '.jsonl')
  let cwd = ''
  let gitBranch = ''
  let quotaHit = false
  let latestPlan = []
  const turns = []
  const touchedFiles = new Set()

  const pushTurn = (role, text, extra = {}) => {
    if (role === 'user' && isInjectedUserWrapper(text)) return
    const cleaned = sanitizeText(mask(text), full ? Infinity : role === 'tool_output' ? 360 : MAX_INLINE_TEXT)
    if (!cleaned && !extra.toolName) return
    if ((role === 'error' || extra.isError) && QUOTA_ERROR_RE.test(text || '')) quotaHit = true
    const prev = turns.at(-1)
    if (
      (role === 'user' || role === 'assistant') &&
      prev?.role === role &&
      prev.text === cleaned &&
      prev.event !== extra.event &&
      !cleaned.includes('[truncated')
    )
      return
    turns.push({
      event: extra.event,
      index: turns.length + 1,
      loc,
      slot: slot++,
      role,
      text: cleaned,
      callId: extra.callId,
      toolName: extra.toolName || null,
      files: extra.files || [],
      isError: Boolean(extra.isError),
      timestamp: extra.timestamp || null,
    })
  }

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue
    loc = rec[LOCATION]
    slot = 0
    const ts = rec.timestamp || rec.ts || null
    const payload = rec.payload && typeof rec.payload === 'object' ? rec.payload : rec

    if (rec.type === 'session_meta' || payload.type === 'session_meta') {
      sessionId = payload.id || rec.id || sessionId
      cwd = payload.cwd || rec.cwd || cwd
      gitBranch = payload.git?.branch || rec.git?.branch || gitBranch
      continue
    }

    if (rec.type === 'turn_context' && payload.cwd && !cwd) {
      cwd = payload.cwd
      continue
    }

    if (payload.type === 'reasoning' && payload.encrypted_content) {
      continue
    }

    if (rec.type === 'response_item' || rec.type === 'event_msg' || rec.role || rec.type === 'error') {
      const itemType = payload.type || rec.type
      if (itemType === 'message' || rec.role === 'user' || rec.role === 'assistant') {
        const role = payload.role || rec.role
        if (role === 'user' || role === 'assistant') {
          const text = extractTextFromContent(payload.content ?? rec.content ?? payload.message)
          pushTurn(role, text, { timestamp: ts, event: rec.type })
        }
      } else if (itemType === 'user_message') {
        const text =
          typeof payload.message === 'string'
            ? payload.message
            : extractTextFromContent(payload.message ?? payload.content)
        if (text) pushTurn('user', text, { timestamp: ts, event: rec.type })
      } else if (itemType === 'agent_message') {
        const text =
          typeof payload.message === 'string'
            ? payload.message
            : extractTextFromContent(payload.message ?? payload.content)
        if (text) pushTurn('assistant', text, { timestamp: ts, event: rec.type })
      } else if (
        itemType === 'function_call' ||
        itemType === 'custom_tool_call' ||
        itemType === 'local_shell_call'
      ) {
        const toolName = payload.name || itemType
        const rawArgs = payload.arguments ?? payload.input ?? payload.action ?? ''
        const plan = parsePlanFromToolCall(toolName, rawArgs)
        if (plan) latestPlan = plan
        const turnFiles = [...extractFilePathsFromArgs(rawArgs)]
        for (const f of turnFiles) touchedFiles.add(f)
        const summary = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs)
        pushTurn('tool_call', summary, { toolName, callId: payload.call_id, files: turnFiles, timestamp: ts })
      } else if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
        const output = unwrapToolOutput(payload.output)
        const isError =
          TOOL_ERROR_RE.test(output) ||
          (QUOTA_ERROR_RE.test(output) && /error|limit|too many requests/i.test(output))
        pushTurn('tool_output', output, {
          toolName: payload.call_id || 'tool',
          callId: payload.call_id,
          isError,
          timestamp: ts,
        })
      } else if (itemType === 'error' || payload.error) {
        const errText =
          typeof payload.message === 'string' ? payload.message : JSON.stringify(payload.error ?? payload)
        pushTurn('error', errText, { isError: true, timestamp: ts })
      }
    }
  }

  const firstUser = turns.find((t) => t.role === 'user')?.text || ''
  const isInternalHelper = INTERNAL_GUARDIAN_SESSION_RE.test(firstUser)
  return {
    agent: 'codex',
    sessionId,
    filePath,
    cwd,
    gitBranch,
    rawBytes,
    estimatedRawTokens: estimateTokens(rawBytes),
    malformedLines,
    quotaHit,
    interruptedMidTurn: detectInterruptedMidTurn(turns, malformedLines),
    isInternalHelper,
    latestPlan,
    turnCount: turns.length,
    preview: normalizeTitlePreview(firstUser, 140),
    touchedFiles: [...touchedFiles],
    updatedAt: stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    turns,
  }
}

export function parseClaudeSession(filePath) {
  const stat = fs.statSync(filePath)
  return getCachedParse(`claude:${filePath}`, stat.mtimeMs, stat.size, () =>
    decodeClaude(filePath, stat, safeParseJsonLines(filePath)),
  )
}

function decodeClaude(filePath, stat, { records, rawBytes, malformedLines }, full = false) {
  let loc, slot
  let sessionId = path.basename(filePath, '.jsonl')
  let cwd = ''
  let gitBranch = ''
  let quotaHit = false
  let latestPlan = []
  const turns = []
  const touchedFiles = new Set()

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue
    loc = rec[LOCATION]
    slot = 0
    if (rec.isMeta || rec.type === 'summary' || rec.type === 'file-history-snapshot') {
      continue
    }
    if (rec.sessionId) sessionId = rec.sessionId
    if (rec.cwd && !cwd) cwd = rec.cwd
    if (rec.gitBranch && !gitBranch) gitBranch = rec.gitBranch

    const ts = rec.timestamp || null
    const msg = rec.message && typeof rec.message === 'object' ? rec.message : null
    if (!msg) continue

    const role = msg.role || rec.type
    const content = msg.content

    if (Array.isArray(content)) {
      const textParts = []
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'tool_use') {
          const plan = parsePlanFromToolCall(block.name, block.input)
          if (plan) latestPlan = plan
          const turnFiles = [...extractFilePathsFromArgs(block.input)]
          for (const f of turnFiles) touchedFiles.add(f)
          turns.push({
            index: turns.length + 1,
            loc,
            slot: slot++,
            role: 'tool_call',
            callId: block.id,
            toolName: block.name || 'tool',
            files: turnFiles,
            text: sanitizeText(JSON.stringify(block.input ?? {}), full ? Infinity : MAX_INLINE_TEXT),
            isError: false,
            timestamp: ts,
          })
        } else if (block.type === 'tool_result') {
          const out = extractTextFromContent(block.content)
          const isError = Boolean(block.is_error) || TOOL_ERROR_RE.test(out)
          if (isError && QUOTA_ERROR_RE.test(out)) quotaHit = true
          turns.push({
            index: turns.length + 1,
            loc,
            slot: slot++,
            role: 'tool_output',
            callId: block.tool_use_id,
            toolName: block.tool_use_id || 'tool',
            files: [],
            text: sanitizeText(mask(out), full ? Infinity : 360),
            isError,
            timestamp: ts,
          })
        }
      }
      const joined = textParts.join('\n').trim()
      if (joined && (role === 'user' || role === 'assistant')) {
        if (role === 'user' && isInjectedUserWrapper(joined)) continue
        turns.push({
          index: turns.length + 1,
          loc,
          slot: slot++,
          role,
          toolName: null,
          files: [],
          text: sanitizeText(mask(joined), full ? Infinity : MAX_INLINE_TEXT),
          isError: false,
          timestamp: ts,
        })
      }
    } else if (typeof content === 'string' && content.trim() && (role === 'user' || role === 'assistant')) {
      if (role === 'user' && isInjectedUserWrapper(content)) continue
      turns.push({
        index: turns.length + 1,
        loc,
        slot: slot++,
        role,
        toolName: null,
        files: [],
        text: sanitizeText(mask(content), full ? Infinity : MAX_INLINE_TEXT),
        isError: false,
        timestamp: ts,
      })
    }
  }

  const firstUser = turns.find((t) => t.role === 'user')?.text || ''
  return {
    agent: 'claude-code',
    sessionId,
    filePath,
    cwd,
    gitBranch,
    rawBytes,
    estimatedRawTokens: estimateTokens(rawBytes),
    malformedLines,
    quotaHit,
    interruptedMidTurn: detectInterruptedMidTurn(turns, malformedLines),
    isInternalHelper: false,
    latestPlan,
    turnCount: turns.length,
    preview: normalizeTitlePreview(firstUser, 140),
    touchedFiles: [...touchedFiles],
    updatedAt: stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    turns,
  }
}

export function parseGeminiSession(filePath) {
  const stat = fs.statSync(filePath)
  return getCachedParse(`gemini:${filePath}`, stat.mtimeMs, stat.size, () => {
    const raw = fs.readFileSync(filePath, 'utf8')
    const rawBytes = Buffer.byteLength(raw, 'utf8')

    let sessionId = path.basename(filePath).replace(/\.(jsonl|json)$/i, '')
    let cwd = ''
    let gitBranch = ''
    let quotaHit = false
    let malformedLines = 0
    let latestPlan = []
    const turns = []
    const touchedFiles = new Set()

    const pushTurn = (role, text, extra = {}) => {
      if (role === 'user' && isInjectedUserWrapper(text)) return
      const cleaned = sanitizeText(text, Infinity)
      if (!cleaned && !extra.toolName) return
      if ((role === 'error' || extra.isError) && QUOTA_ERROR_RE.test(text || '')) quotaHit = true
      turns.push({
        index: turns.length + 1,
        role,
        text: cleaned,
        toolName: extra.toolName || null,
        files: extra.files || [],
        isError: Boolean(extra.isError),
        timestamp: extra.timestamp || null,
      })
    }

    const processRecord = (rec) => {
      if (!rec || typeof rec !== 'object') return
      if (rec.sessionId) sessionId = rec.sessionId
      if (rec.cwd && !cwd) cwd = rec.cwd
      if (rec.workspaceRoot && !cwd) cwd = rec.workspaceRoot
      if (rec.gitBranch && !gitBranch) gitBranch = rec.gitBranch

      const ts = rec.timestamp || rec.createdAt || null
      const rawRole = String(rec.type || rec.role || '').toLowerCase()

      if (rawRole === 'error' || rec.error) {
        const errText =
          typeof rec.message === 'string'
            ? rec.message
            : typeof rec.content === 'string'
              ? rec.content
              : JSON.stringify(rec.error ?? rec)
        pushTurn('error', errText, { isError: true, timestamp: ts })
        return
      }

      // Handle Gemini Content { role: 'user'|'model', parts: [...] }
      if (Array.isArray(rec.parts)) {
        const role = rawRole === 'user' ? 'user' : 'assistant'
        const textParts = []
        for (const part of rec.parts) {
          if (!part || typeof part !== 'object') continue
          if (part.thought) continue
          if (typeof part.text === 'string' && part.text.trim()) {
            textParts.push(part.text)
          } else if (part.functionCall) {
            const toolName = part.functionCall.name || 'tool'
            const args = part.functionCall.args ?? {}
            const plan = parsePlanFromToolCall(toolName, args)
            if (plan) latestPlan = plan
            const turnFiles = [...extractFilePathsFromArgs(args)]
            for (const f of turnFiles) touchedFiles.add(f)
            pushTurn('tool_call', JSON.stringify(args), { toolName, files: turnFiles, timestamp: ts })
          } else if (part.functionResponse) {
            const out = unwrapToolOutput(part.functionResponse.response ?? part.functionResponse)
            const isError = TOOL_ERROR_RE.test(out)
            pushTurn('tool_output', out, {
              toolName: part.functionResponse.name || 'tool',
              isError,
              timestamp: ts,
            })
          }
        }
        if (textParts.length) {
          pushTurn(role, textParts.join('\n'), { timestamp: ts })
        }
        return
      }

      // Handle Gemini CLI message records { type: 'user'|'gemini'|'assistant', content, toolCalls }
      if (rawRole === 'user' || rawRole === 'gemini' || rawRole === 'assistant' || rawRole === 'model') {
        const role = rawRole === 'user' ? 'user' : 'assistant'
        const text = extractTextFromContent(rec.content ?? rec.message ?? rec.text ?? '')
        if (text) pushTurn(role, text, { timestamp: ts })

        if (Array.isArray(rec.toolCalls)) {
          for (const tc of rec.toolCalls) {
            if (!tc || typeof tc !== 'object') continue
            const toolName = tc.name || 'tool'
            const args = tc.args ?? tc.arguments ?? {}
            const plan = parsePlanFromToolCall(toolName, args)
            if (plan) latestPlan = plan
            const turnFiles = [...extractFilePathsFromArgs(args)]
            for (const f of turnFiles) touchedFiles.add(f)
            pushTurn('tool_call', JSON.stringify(args), { toolName, files: turnFiles, timestamp: ts })
            if (tc.result !== undefined || tc.output !== undefined) {
              const out = unwrapToolOutput(tc.result ?? tc.output)
              const isError = Boolean(tc.status === 'error' || tc.isError) || TOOL_ERROR_RE.test(out)
              pushTurn('tool_output', out, { toolName, isError, timestamp: ts })
            }
          }
        }
      }
    }

    if (filePath.endsWith('.json')) {
      try {
        const obj = JSON.parse(raw)
        if (obj && typeof obj === 'object') {
          if (obj.sessionId) sessionId = obj.sessionId
          if (obj.cwd) cwd = obj.cwd
          if (obj.workspaceRoot && !cwd) cwd = obj.workspaceRoot
          const list = Array.isArray(obj.messages)
            ? obj.messages
            : Array.isArray(obj.history)
              ? obj.history
              : []
          for (const item of list) processRecord(item)
        }
      } catch {
        malformedLines += 1
      }
    } else {
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          processRecord(JSON.parse(trimmed))
        } catch {
          malformedLines += 1
        }
      }
    }

    const firstUser = turns.find((t) => t.role === 'user')?.text || ''
    return {
      agent: 'gemini',
      sessionId,
      filePath,
      cwd,
      gitBranch,
      rawBytes,
      estimatedRawTokens: estimateTokens(rawBytes),
      malformedLines,
      quotaHit,
      interruptedMidTurn: detectInterruptedMidTurn(turns, malformedLines),
      isInternalHelper: false,
      latestPlan,
      turnCount: turns.length,
      preview: normalizeTitlePreview(firstUser, 140),
      touchedFiles: [...touchedFiles],
      updatedAt: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
      turns,
    }
  })
}

export function parseAntigravityConversation(dirPath) {
  const sessionId = path.basename(dirPath)
  let latestMtimeMs = 0
  let rawBytes = 0
  let malformedLines = 0
  let cwd = ''
  let gitBranch = ''
  let quotaHit = false
  let latestPlan = []
  const turns = []
  const touchedFiles = new Set()

  let entries = []
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return null
  }

  const pushTurn = (role, text, extra = {}) => {
    if (role === 'user' && isInjectedUserWrapper(text)) return
    const cleaned = sanitizeText(text, Infinity)
    if (!cleaned && !extra.toolName) return
    if ((role === 'error' || extra.isError) && QUOTA_ERROR_RE.test(text || '')) quotaHit = true
    turns.push({
      index: turns.length + 1,
      role,
      text: cleaned,
      toolName: extra.toolName || null,
      files: extra.files || [],
      isError: Boolean(extra.isError),
      timestamp: extra.timestamp || null,
    })
  }

  // 1. Parse JSONL transcripts if present (Antigravity CLI)
  const jsonlFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
    .map((e) => path.join(dirPath, e.name))
    .sort()

  for (const jf of jsonlFiles) {
    try {
      const st = fs.statSync(jf)
      if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs
      const parsed = safeParseJsonLines(jf)
      rawBytes += parsed.rawBytes
      malformedLines += parsed.malformedLines

      for (const rec of parsed.records) {
        if (!rec || typeof rec !== 'object') continue
        if (rec.cwd && !cwd) cwd = rec.cwd
        if (rec.workspace && !cwd) cwd = rec.workspace
        if (rec.gitBranch && !gitBranch) gitBranch = rec.gitBranch
        const ts = rec.timestamp || rec.ts || null
        const rawRole = String(rec.role || rec.type || '').toLowerCase()

        if (rawRole === 'user' || rawRole === 'user_message') {
          const text = extractTextFromContent(rec.content ?? rec.text ?? rec.message ?? '')
          pushTurn('user', text, { timestamp: ts })
        } else if (rawRole === 'assistant' || rawRole === 'model' || rawRole === 'agent_message') {
          const text = extractTextFromContent(rec.content ?? rec.text ?? rec.message ?? '')
          pushTurn('assistant', text, { timestamp: ts })
        } else if (rawRole === 'tool_call' || rawRole === 'function_call') {
          const toolName = rec.name || rec.tool || 'tool'
          const args = rec.arguments ?? rec.args ?? rec.input ?? ''
          const plan = parsePlanFromToolCall(toolName, args)
          if (plan) latestPlan = plan
          const turnFiles = [...extractFilePathsFromArgs(args)]
          for (const f of turnFiles) touchedFiles.add(f)
          pushTurn('tool_call', typeof args === 'string' ? args : JSON.stringify(args), {
            toolName,
            files: turnFiles,
            timestamp: ts,
          })
        } else if (
          rawRole === 'tool_result' ||
          rawRole === 'tool_output' ||
          rawRole === 'function_call_output'
        ) {
          const out = unwrapToolOutput(rec.output ?? rec.content ?? rec.result ?? '')
          const isError = Boolean(rec.isError || rec.is_error) || TOOL_ERROR_RE.test(out)
          pushTurn('tool_output', out, { toolName: rec.name || 'tool', isError, timestamp: ts })
        } else if (rawRole === 'error' || rec.error) {
          const errText = typeof rec.message === 'string' ? rec.message : JSON.stringify(rec.error ?? rec)
          pushTurn('error', errText, { isError: true, timestamp: ts })
        }
      }
    } catch {
      // Ignore unreadable transcript file.
    }
  }

  // 2. Parse Markdown artifacts (Antigravity App / IDE brain artifacts: task.md, implementation_plan.md, walkthrough.md, proposal.md)
  const preferredOrder = ['task.md', 'implementation_plan.md', 'proposal.md', 'walkthrough.md']
  const mdFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name)
    .sort((a, b) => {
      const ia = preferredOrder.indexOf(a)
      const ib = preferredOrder.indexOf(b)
      if (ia !== -1 && ib !== -1) return ia - ib
      if (ia !== -1) return -1
      if (ib !== -1) return 1
      return a.localeCompare(b)
    })

  for (const mdName of mdFiles) {
    const fullPath = path.join(dirPath, mdName)
    try {
      const st = fs.statSync(fullPath)
      if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs
      const content = fs.readFileSync(fullPath, 'utf8')
      rawBytes += Buffer.byteLength(content, 'utf8')
      touchedFiles.add(mdName)

      if (mdName === 'task.md' || !latestPlan.length) {
        const checklist = parseMarkdownChecklist(content)
        if (checklist.length) latestPlan = checklist
      }

      // Extract workspace path hint if present in artifact or sibling metadata.
      if (!cwd) {
        const cwdMatch = content.match(/(\/(?:Users|home)\/[^\s`'"<>)]+)/)
        if (cwdMatch) {
          const candidate = cwdMatch[1].replace(/[.,;:]$/, '')
          const parts = candidate.split('/')
          if (parts.length >= 4) cwd = parts.slice(0, 5).join('/')
        }
      }

      const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim()
      if (mdName === 'task.md' && !turns.some((t) => t.role === 'user')) {
        pushTurn('user', heading ? `[Antigravity Task] ${heading}\n${content}` : content)
      } else {
        pushTurn('assistant', `[Artifact: ${mdName}]\n${content}`, { files: [mdName] })
      }
    } catch {
      // Ignore unreadable markdown file.
    }
  }

  // 3. Inspect *.metadata.json for workspace / summary hints
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.metadata.json')) continue
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dirPath, e.name), 'utf8'))
      if (!cwd && typeof meta.workspace === 'string') cwd = meta.workspace
      if (!cwd && typeof meta.cwd === 'string') cwd = meta.cwd
      if (!turns.some((t) => t.role === 'user') && typeof meta.summary === 'string' && meta.summary.trim()) {
        turns.unshift({
          index: 1,
          role: 'user',
          text: sanitizeText(meta.summary, Infinity),
          toolName: null,
          files: [],
          isError: false,
          timestamp: meta.updatedAt || null,
        })
        turns.forEach((t, idx) => {
          t.index = idx + 1
        })
      }
    } catch {
      // Ignore invalid metadata.
    }
  }

  if (!latestMtimeMs) {
    try {
      latestMtimeMs = fs.statSync(dirPath).mtimeMs
    } catch {
      latestMtimeMs = Date.now()
    }
  }

  const firstUser = turns.find((t) => t.role === 'user')?.text || turns[0]?.text || ''
  return {
    agent: 'antigravity',
    sessionId,
    filePath: dirPath,
    cwd,
    gitBranch,
    rawBytes,
    estimatedRawTokens: estimateTokens(rawBytes),
    malformedLines,
    quotaHit,
    interruptedMidTurn: detectInterruptedMidTurn(turns, malformedLines),
    isInternalHelper: false,
    latestPlan,
    turnCount: turns.length,
    preview: normalizeTitlePreview(firstUser, 140),
    touchedFiles: [...touchedFiles],
    updatedAt: new Date(latestMtimeMs).toISOString(),
    mtimeMs: latestMtimeMs,
    turns,
  }
}

function cwdMatches(sessionCwd, targetCwd) {
  if (!sessionCwd || !targetCwd) return false
  const a = path.resolve(sessionCwd)
  const b = path.resolve(targetCwd)
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep)
}

export function discoverSessions(options = {}) {
  scanning = true
  try {
    return scan(options)
  } finally {
    scanning = false
    if (dirty) flushCache()
  }
}

function scan(options) {
  const {
    agent = 'all',
    cwd = '',
    limit = 20,
    includeEmpty = false,
    env = process.env,
    codexRoot,
    codexRoots = codexRoot ? [codexRoot] : resolveCodexRoots(env),
    claudeRoots = resolveClaudeProjectsRoots(env),
    geminiTmpRoot = resolveGeminiTmpRoot(env),
    antigravityRoots = resolveAntigravityRoots(env),
  } = options

  const candidates = []

  if (agent === 'all' || agent === 'codex') {
    const codexHome = codexRoot ? path.dirname(codexRoot) : resolveCodexHome(env)
    const titleIndex = loadCodexSessionIndex(codexHome)
    const files = []
    for (const root of codexRoots) {
      walkFiles(root, (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'), files)
    }
    files.sort((a, b) => {
      try {
        return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs
      } catch {
        return path.basename(b).localeCompare(path.basename(a))
      }
    })
    for (const filePath of files.slice(0, 250)) {
      try {
        const parsed = parseCodexSession(filePath)
        const indexedTitle = titleIndex.get(parsed.sessionId)
        if (!parsed.isInternalHelper && (includeEmpty || parsed.turnCount > 0)) {
          candidates.push(indexedTitle ? { ...parsed, preview: indexedTitle } : parsed)
        }
      } catch {
        // Ignore unreadable files.
      }
    }
  }

  if (agent === 'all' || agent === 'claude-code') {
    const claudeFiles = []
    for (const root of claudeRoots) {
      walkFiles(root, (name) => name.endsWith('.jsonl'), claudeFiles)
    }
    claudeFiles.sort((a, b) => {
      try {
        return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs
      } catch {
        return 0
      }
    })
    for (const filePath of claudeFiles.slice(0, 250)) {
      try {
        const parsed = parseClaudeSession(filePath)
        if (includeEmpty || parsed.turnCount > 0) candidates.push(parsed)
      } catch {
        // Ignore unreadable files.
      }
    }
  }

  if (agent === 'all' || agent === 'gemini') {
    const geminiFiles = walkFiles(
      geminiTmpRoot,
      (name, fullPath) =>
        (fullPath.includes(`${path.sep}chats${path.sep}`) &&
          name.startsWith('session-') &&
          (name.endsWith('.jsonl') || name.endsWith('.json'))) ||
        (fullPath.includes(`${path.sep}checkpoints${path.sep}`) && name.endsWith('.json')),
    )
    geminiFiles.sort((a, b) => {
      try {
        return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs
      } catch {
        return 0
      }
    })
    for (const filePath of geminiFiles.slice(0, 250)) {
      try {
        const parsed = parseGeminiSession(filePath)
        if (includeEmpty || parsed.turnCount > 0) candidates.push(parsed)
      } catch {
        // Ignore unreadable files.
      }
    }
  }

  if (agent === 'all' || agent === 'antigravity') {
    const seenIds = new Set()
    const convDirs = []
    for (const root of antigravityRoots) {
      if (!root || !fs.existsSync(root)) continue
      try {
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          if (seenIds.has(entry.name)) continue
          seenIds.add(entry.name)
          convDirs.push(path.join(root, entry.name))
        }
      } catch {
        // Ignore unreadable root.
      }
    }
    convDirs.sort((a, b) => {
      try {
        return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs
      } catch {
        return 0
      }
    })
    for (const dirPath of convDirs.slice(0, 250)) {
      try {
        const parsed = parseAntigravityConversation(dirPath)
        if (parsed && (includeEmpty || parsed.turnCount > 0)) candidates.push(parsed)
      } catch {
        // Ignore unreadable conversation dir.
      }
    }
  }

  // Orca-inspired canonical deduplication across roots: keep the richer/newer physical session copy.
  const dedupedMap = new Map()
  for (const s of candidates) {
    const key = `${s.agent}:${s.sessionId}`
    const prev = dedupedMap.get(key)
    if (
      !prev ||
      s.turnCount > prev.turnCount ||
      (s.turnCount === prev.turnCount && s.updatedAt > prev.updatedAt)
    ) {
      dedupedMap.set(key, s)
    }
  }
  const deduped = [...dedupedMap.values()]

  deduped.sort((a, b) => {
    const aMatch = cwd ? (cwdMatches(a.cwd, cwd) ? 1 : 0) : 0
    const bMatch = cwd ? (cwdMatches(b.cwd, cwd) ? 1 : 0) : 0
    if (aMatch !== bMatch) return bMatch - aMatch
    return b.updatedAt.localeCompare(a.updatedAt)
  })

  return deduped.slice(0, limit).map(finalizeSignals)
}

export function findSessionByIdOrLatest(options = {}) {
  const { sessionId, agent = 'all', cwd = '', ...rest } = options
  return chooseSession(discoverSessions({ ...rest, agent, cwd, limit: 10000 }), sessionId)
}

export function chooseSession(sessions, id) {
  if (!id) return sessions[0] || null
  const exact = sessions.filter((s) => s.sessionId === id)
  const hits = exact.length
    ? exact
    : sessions.filter((s) => s.sessionId.includes(id) || path.basename(s.filePath || '').includes(id))
  if (hits.length > 1) throw new Error('会话标识有多个匹配，请指定来源和完整 ID')
  return hits[0] || null
}

export function readTurn(session, turn) {
  if (!turn.loc || !(turn.text.includes('[truncated ') || turn.text.includes('[encoded blob omitted]')))
    return mask(turn.text || '')
  const { start, length } = turn.loc
  const fd = fs.openSync(session.filePath, 'r')
  try {
    const stat = fs.fstatSync(fd)
    if (stat.size !== session.rawBytes || stat.mtimeMs !== session.mtimeMs)
      throw new Error('源日志已更新，请刷新会话')
    const bytes = Buffer.alloc(length)
    if (fs.readSync(fd, bytes, 0, length, start) !== length) throw new Error('无法读取完整原文')
    if (digest(bytes.toString()) !== turn.loc.hash) throw new Error('源记录已被改写，请刷新')
    const decode = session.agent === 'codex' ? decodeCodex : decodeClaude
    const result = decode(session.filePath, stat, { records: [JSON.parse(bytes.toString())] }, true)
    const item = result.turns[turn.slot]
    if (!item || item.role !== turn.role) throw new Error('原文位置已变化，请刷新')
    return mask(item.text)
  } finally {
    fs.closeSync(fd)
  }
}

export function finalizeSignals(s) {
  const last = s.turns.at(-1)
  s.hadQuota = Boolean(s.hadQuota || s.quotaHit)
  s.quotaHit = Boolean(last && (last.isError || last.role === 'error') && QUOTA_ERROR_RE.test(last.text))
  s.contextHit = Boolean(
    last?.isError && /context.*(length|window|limit)|too many tokens|上下文.{0,6}(超|满)/i.test(last.text),
  )
  s.interruptedMidTurn = detectInterruptedMidTurn(s.turns, s.malformedLines)
  s.state = s.quotaHit
    ? 'quota'
    : s.contextHit
      ? 'context'
      : s.interruptedMidTurn
        ? 'pending'
        : s.latestPlan?.length && s.latestPlan.every((p) => ['completed', 'done'].includes(p.status))
          ? 'done'
          : 'review'
  return s
}
