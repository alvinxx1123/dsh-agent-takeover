const $ = (id) => document.getElementById(id)
const esc = (v) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
const cleanText = (v) =>
  String(v ?? '')
    .replace(/\n?\.\.\.\s*\[truncated \d+ chars\]/gi, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?/g, ' ')
    .replace(/\s*\|\s*/g, ' · ')
    .replace(/\s+/g, ' ')
    .trim()
const key = (s) => JSON.stringify([s.agent, s.sessionId])
const ref = (s) => ({ agent: s.agent, sessionId: s.sessionId })
const formatSize = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.ceil(n / 1024)) + ' KB')
const formatTokens = (n) =>
  n >= 1000000 ? (n / 1000000).toFixed(2) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n || 0)
const receiptLabels = {
  admitted: '已入队',
  running: '执行中',
  turn_completed: '首轮结束',
  stalled: '疑似卡住',
  error: '出错',
  stopped: '已中止',
  superseded: '已被新接力接续',
}
const TERMINAL_RECEIPT = new Set(['turn_completed', 'error', 'stopped', 'superseded'])
const formatDuration = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
const receiptActive = (receipt) => receipt && !TERMINAL_RECEIPT.has(receipt.status)
const setOptions = (el, list, first) => {
  el.replaceChildren()
  if (first) el.add(new Option(first, ''))
  for (const [k, v] of list) el.add(new Option(v, k))
}
const ago = (date) => {
  let m = Math.max(0, Math.floor((Date.now() - Date.parse(date)) / 60000))
  return m < 1
    ? '刚刚'
    : m < 60
      ? m + ' 分钟前'
      : m < 1440
        ? Math.floor(m / 60) + ' 小时前'
        : Math.floor(m / 1440) + ' 天前'
}

// =========================================================
// Dual Brand Theme (Claude / DeepSeek) & View Mode State
// =========================================================
const THEME_KEY = 'dsh-takeover:theme'
const VIEW_KEY = 'dsh-takeover:view'

function detectInitialTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'claude' || saved === 'deepseek') return saved
    // Try detecting host DSH theme when embedded in iframe
    if (window !== parent) {
      const hostHtml = parent.document?.documentElement
      const hostClasses = (hostHtml?.className || '') + ' ' + (parent.document?.body?.className || '')
      if (/claude/i.test(hostClasses) || hostHtml?.dataset?.theme === 'claude') return 'claude'
      if (/deepseek/i.test(hostClasses) || hostHtml?.dataset?.theme === 'deepseek') return 'deepseek'
    }
  } catch {
    // Ignore cross-origin or storage errors
  }
  return 'claude'
}

function applyTheme(theme) {
  const next = theme === 'deepseek' ? 'deepseek' : 'claude'
  document.documentElement.dataset.theme = next
  document.querySelectorAll('#themeSwitch [data-theme-set]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.themeSet === next))
  })
  try {
    localStorage.setItem(THEME_KEY, next)
  } catch {}
}

let viewMode = 'list'
try {
  const savedView = localStorage.getItem(VIEW_KEY)
  if (savedView === 'grid' || savedView === 'list') viewMode = savedView
} catch {}

function applyViewMode(mode) {
  viewMode = mode === 'grid' ? 'grid' : 'list'
  $('rows').classList.toggle('grid-view', viewMode === 'grid')
  document.querySelectorAll('#viewSwitch [data-view]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.view === viewMode))
  })
  try {
    localStorage.setItem(VIEW_KEY, viewMode)
  } catch {}
}

applyTheme(detectInitialTheme())
applyViewMode(viewMode)

$('themeSwitch').onclick = (e) => {
  const btn = e.target.closest('[data-theme-set]')
  if (btn) applyTheme(btn.dataset.themeSet)
}
$('viewSwitch').onclick = (e) => {
  const btn = e.target.closest('[data-view]')
  if (btn) {
    applyViewMode(btn.dataset.view)
    render()
  }
}

async function api(path, data, signal) {
  const res = await fetch(API_BASE + '/api/' + path, {
    signal,
    cache: 'no-store',
    ...(data
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }
      : {}),
  })
  const json = await res.json()
  if (!res.ok) throw Error(json.error || '请求失败')
  return json
}
const drafts = new Map(),
  picked = new Set()
let data = [],
  workspaces = [],
  history = [],
  receipts = [],
  names = {},
  filter = 'all',
  direct = false,
  hostCwd = ''
const labels = {
  quota: '429 中断',
  context: '上下文已满',
  pending: '待继续',
  review: '待核对',
  done: '计划完成',
}
const interrupted = (s) => ['quota', 'context'].includes(s.state)
const matches = (s, k) =>
  k === 'all' ||
  (k === 'break' ? interrupted(s) : k === 'pending' ? ['pending', 'review'].includes(s.state) : s.state === k)

function renderKpis() {
  const totalBytes = data.reduce((sum, s) => sum + (s.rawBytes || 0), 0)
  const totalToks = data.reduce((sum, s) => sum + (s.estimatedRawTokens || 0), 0)
  const breakCount = data.filter(interrupted).length
  const reviewCount = data.filter((s) => ['pending', 'review'].includes(s.state)).length
  $('kpiTotal').textContent = String(data.length)
  $('kpiWsSub').textContent = `覆盖 ${workspaces.length} 个工作区`
  $('kpiBreak').textContent = String(breakCount)
  $('kpiBreakSub').textContent = breakCount ? `另有 ${reviewCount} 条待核对` : `${reviewCount} 条待核对 · 无中断`
  $('kpiVolume').textContent = formatSize(totalBytes)
  $('kpiTokSub').textContent = `约 ${formatTokens(totalToks)} tok 原日志`
  $('kpiHist').textContent = String(history.length)
}

function renderWorkspacePills() {
  const currentWs = $('ws').value
  if (!workspaces.length) {
    $('wsPills').replaceChildren()
    return
  }
  const pills = [
    `<button type="button" class="ws-pill" data-ws-pick="" aria-pressed="${!currentWs}"><span class="ws-pill-name">全部工作区</span><span class="ws-pill-cnt">${data.length}</span></button>`,
    ...workspaces.slice(0, 8).map(
      (w) =>
        `<button type="button" class="ws-pill" data-ws-pick="${esc(w.path)}" aria-pressed="${currentWs === w.path}" title="${esc(w.path)}"><span class="ws-pill-name">${esc(w.name)}</span><span class="ws-pill-cnt">${w.count}</span></button>`,
    ),
  ]
  $('wsPills').innerHTML = pills.join('')
}

function syncSortSeg() {
  const idx = String($('sort').selectedIndex)
  document.querySelectorAll('#sortSeg [data-sort]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.sort === idx))
  })
}

function agentDotClass(agent) {
  if (agent === 'claude-code') return 'claude'
  if (agent === 'gemini') return 'gemini'
  if (agent === 'antigravity') return 'antigravity'
  return ''
}

function render() {
  renderKpis()
  renderWorkspacePills()
  syncSortSeg()
  const q = $('q').value.trim().toLowerCase()
  const list = data.filter(
    (s) =>
      (!$('ws').value || s.cwd === $('ws').value) &&
      (!$('agent').value || s.agent === $('agent').value) &&
      [s.title, s.hint, s.preview, s.cwd, s.sessionId].join(' ').toLowerCase().includes(q),
  )
  let shown = list.filter((s) => matches(s, filter))
  const tabLabels = { all: '全部', break: '中断', pending: '待核对', done: '计划完成' }
  $('tabs').innerHTML =
    Object.entries(tabLabels)
      .map(
        ([k, v]) =>
          `<button data-tab="${k}" aria-pressed="${filter === k}">${v}<span>${list.filter((s) => matches(s, k)).length}</span></button>`,
      )
      .join('') + `<small>共 ${shown.length} 条会话</small>`
  const score = (s) =>
    (s.cwd === hostCwd && hostCwd ? 60 : 0) +
    (s.nextStep ? 15 : 0) -
    Math.max(0, Date.now() - Date.parse(s.updatedAt)) / 3600000
  const best = shown
    .filter(
      (s) =>
        interrupted(s) &&
        Date.now() - Date.parse(s.updatedAt) < 7 * 86400000 &&
        !history.some((h) => h.sources.some((t) => key(t) === key(s) && t.count >= s.turnCount)),
    )
    .sort((a, b) => score(b) - score(a))[0]
  const sort = $('sort').selectedIndex
  if (sort === 1) shown.sort((a, b) => Number(interrupted(b)) - Number(interrupted(a)))
  if (sort === 2 || sort === 3)
    shown.sort((a, b) => (sort === 2 ? b.rawBytes - a.rawBytes : b.estimatedRawTokens - a.estimatedRawTokens))

  $('rows').classList.toggle('grid-view', viewMode === 'grid')
  $('rows').innerHTML =
    shown
      .map((s) => {
        const state = interrupted(s) ? 0 : s.state === 'done' ? 2 : s.state === 'pending' ? 1 : 3
        const wsName = s.cwd?.split('/').pop() || '目录未知'
        const metricLabel = `${formatSize(s.rawBytes)} · ${formatTokens(s.estimatedRawTokens)} tok`
        const timeLabel =
          sort >= 2
            ? sort === 2
              ? formatSize(s.rawBytes)
              : '≈' + formatTokens(s.estimatedRawTokens) + ' tok'
            : ago(s.updatedAt)
        const dotCls = agentDotClass(s.agent)

        if (viewMode === 'grid') {
          return `<div class="line ${s === best ? 'recommend' : ''}"><input type="checkbox" aria-label="选择${esc(s.title)}" data-check="${s.id}" ${picked.has(key(s)) ? 'checked' : ''}>
          <button class="item" data-id="${s.id}">
            <span class="info">
              <strong class="item-title">${s === best ? '<span class="rec-pill">推荐接力</span>' : ''}${esc(cleanText(s.title))}</strong>
              <span class="meta">
                <span class="agent-chip"><i class="${dotCls}"></i>${esc(names[s.agent] || s.agent)}</span>
                <span class="ws-chip">${esc(wsName)}</span>
                <span class="metrics-pill">${esc(metricLabel)}</span>
                <span class="hint-text">${esc(cleanText(s.hint))}</span>
              </span>
            </span>
            <span class="card-foot">
              <span class="state state${state}">${labels[s.state] || '待核对'}</span>
              <time title="${esc(s.updatedAt)}">${esc(timeLabel)}</time>
              <span class="go">预览接力 →</span>
            </span>
          </button></div>`
        }

        return `<div class="line ${s === best ? 'recommend' : ''}"><input type="checkbox" aria-label="选择${esc(s.title)}" data-check="${s.id}" ${picked.has(key(s)) ? 'checked' : ''}>
    <button class="item" data-id="${s.id}">
    <span class="info"><strong class="item-title">${s === best ? '<span class="rec-pill">推荐接力</span>' : ''}${esc(cleanText(s.title))}</strong>
    <span class="meta"><span class="agent-chip"><i class="${dotCls}"></i>${esc(names[s.agent] || s.agent)}</span><span class="ws-chip">${esc(wsName)}</span><span class="hint-text">${esc(cleanText(s.hint))}</span></span></span>
    <span class="metrics-pill">${esc(metricLabel)}</span>
    <span><span class="state state${state}">${labels[s.state] || '待核对'}</span></span>
    <time title="${esc(s.updatedAt)}">${esc(timeLabel)}</time><span class="go">预览接力 →</span></button></div>`
      })
      .join('') ||
    `<div id="empty">${data.length ? '没有匹配的会话<button class="btn" id="reset">清除筛选</button>' : '未发现可接力的本地会话，请检查日志目录或适配器配置。'}</div>`
  $('dock').hidden = !picked.size
  $('count').textContent =
    '已选 ' +
    picked.size +
    ' 条 · ' +
    new Set(data.filter((s) => picked.has(key(s))).map((s) => s.cwd)).size +
    ' 个项目'
  $('merge').textContent = picked.size > 1 ? '预览合并' : '预览接力'
}
async function load() {
  $('refresh').disabled = true
  try {
    const result = await api('sessions?agent=all&limit=250')
    data = result.sessions.map((s, id) => ({ ...s, id }))
    workspaces = result.workspaces || []
    history = result.history
    receipts = result.receipts || []
    direct = result.canDirectLaunch
    hostCwd = result.defaultCwd
    names = Object.fromEntries(result.adapters.map((a) => [a.id, a.label]))
    for (const k of picked) if (!data.some((s) => key(s) === k)) picked.delete(k)
    for (const [id, options, label] of [
      ['ws', workspaces.map((w) => [w.path, w.name + ' · ' + w.count]), '全部工作区'],
      ['agent', Object.entries(names).filter(([k]) => result.counts[k]), '全部来源'],
    ]) {
      const old = $(id).value
      setOptions($(id), options, label)
      if (options.some(([k]) => old === k)) $(id).value = old
    }
    setOptions($('task'), Object.entries(result.taskTypes), '自动识别')
    render()
  } catch (e) {
    $('rows').textContent = '读取失败，请刷新。' + e.message
  } finally {
    $('refresh').disabled = false
  }
}
$('refresh').onclick = load
$('kpiBreakCard').onclick = () => {
  filter = filter === 'break' ? 'all' : 'break'
  render()
}
$('kpiHistCard').onclick = () => $('history').click()
$('wsPills').onclick = (e) => {
  const pill = e.target.closest('[data-ws-pick]')
  if (!pill) return
  $('ws').value = pill.dataset.wsPick
  render()
}
$('sortSeg').onclick = (e) => {
  const btn = e.target.closest('[data-sort]')
  if (!btn) return
  $('sort').selectedIndex = Number(btn.dataset.sort)
  render()
}
$('tabs').onclick = (e) => {
  const tab = e.target.closest('[data-tab]')
  if (tab) {
    filter = tab.dataset.tab
    render()
    document.querySelector('[data-tab="' + filter + '"]').focus()
  }
}
for (const id of ['ws', 'agent', 'q', 'sort']) $(id).oninput = render
$('rows').onchange = (e) => {
  let s = data[+e.target.dataset.check]
  e.target.checked ? picked.add(key(s)) : picked.delete(key(s))
  render()
  document.querySelector('[data-check="' + s.id + '"]').focus()
}
$('rows').onclick = (e) => {
  const b = e.target.closest('.item')
  if (b) openDrawer([data[+b.dataset.id]])
  if (e.target.id === 'reset') {
    filter = 'all'
    for (let id of ['ws', 'agent', 'q']) $(id).value = ''
    render()
  }
}
$('clear').onclick = () => {
  picked.clear()
  render()
}
$('merge').onclick = () => openDrawer(data.filter((s) => picked.has(key(s))))
document.onkeydown = (e) => {
  if (e.key === '/' && !document.querySelector('dialog[open]') && document.activeElement !== $('q')) {
    e.preventDefault()
    $('q').focus()
  }
}
let selected = [],
  draft,
  draftKey,
  capsule,
  revision = 0,
  controller,
  timer,
  sending = false,
  recallVersion = 0,
  previous = null
const drawer = $('drawer')
const message = (text) => {
  $('message').textContent = text
}
const status = (text) => {
  $('status').textContent = text
}
function menu(show) {
  $('actions').hidden = !show
  $('more').setAttribute('aria-expanded', String(show))
}
function lock(value) {
  for (const id of ['launch', 'more', 'refine']) $(id).disabled = value
  if (value) menu(false)
}
function invalidate() {
  revision++
  clearTimeout(timer)
  controller?.abort()
  capsule = null
  lock(true)
  $('outbound').textContent = '等待更新'
  $('md').textContent = '等待更新'
  message('')
  status('正在生成…')
}
function openDrawer(list, prior = null) {
  if (!list.length || sending) return
  selected = list
  const paths = [...new Set(list.map((s) => s.cwd).filter(Boolean))]
  if (!paths.length && hostCwd) paths.push(hostCwd)
  if (!paths.length) paths.push(...new Set(data.map((s) => s.cwd).filter(Boolean)))
  setOptions(
    $('target'),
    paths.map((p) => [
      p,
      paths.filter((k) => k.split('/').at(-1) === p.split('/').at(-1)).length > 1
        ? p
        : p.split('/').at(-1) || p,
    ]),
    paths.length !== 1 || list.some((s) => !s.cwd) ? '请选择目标项目' : '',
  )
  if (prior) $('target').value = prior.cwd
  $('sources').textContent = list
    .map(
      (s) =>
        (names[s.agent] || s.agent) +
        ' · ' +
        cleanText(s.title) +
        ' · ' +
        s.effectiveTurns +
        ' 条消息 · ' +
        formatSize(s.rawBytes) +
        (s.hadQuota && !s.quotaHit ? ' · 曾限流' : ''),
    )
    .join(' ／ ')
  $('body').scrollTop = 0
  drawer.querySelectorAll('details').forEach((d) => (d.open = false))
  drawer.showModal()
  changeTarget(prior)
}
function changeTarget(prior = null) {
  invalidate()
  recallVersion++
  previous = prior
  const cwd = $('target').value
  $('heading').textContent = prior ? '确认增量接力' : '确认接力'
  $('editor').hidden = true
  $('path').textContent = cwd || '指定工作区后才能准备接力。其他项目仅作参考。'
  $('historyHint').replaceChildren()
  $('branch').textContent = ''
  $('matches').replaceChildren()
  $('query').value = ''
  $('tools').checked = false
  $('engine').value = 'local'
  $('remote').hidden = true
  if (!cwd) {
    status('等待选择目录')
    if (!$('target').options[1]) message('未发现可用项目目录，请在项目根目录通过 CLI 指定 --cwd 后启动。')
    return
  }
  const last =
    selected.length === 1 &&
    history.find((h) => h.cwd === cwd && h.sources.length === 1 && key(h.sources[0]) === key(selected[0]))
  if (last) {
    const label = prior ? '改为完整接力' : '仅发送新增内容'
    $('historyHint').innerHTML =
      `上次已交接 ${last.sources[0].count} 条记录 <button id="delta">${label}</button>`
    $('delta').onclick = () => changeTarget(prior ? null : last)
  }
  draftKey = JSON.stringify([selected.map(key).sort(), cwd, prior?.id])
  draft = drafts.get(draftKey) || { plan: null, extra: '', detail: 'standard', task: '', pins: [] }
  drafts.set(draftKey, draft)
  $('plan').value = draft.plan ?? ''
  $('extra').value = draft.extra
  $('detail').value = draft.detail
  $('task').value = draft.task
  for (const id of ['summary', 'rules', 'checks', 'git', 'pins', 'phases']) $(id).replaceChildren()
  refresh()
}
$('target').onchange = () => changeTarget()
$('close').onclick = () => drawer.close()
drawer.oncancel = (e) => {
  if (sending) e.preventDefault()
}
drawer.onclose = () => {
  invalidate()
  recallVersion++
  $('secret').value = ''
}
function refresh(delay = 0, mode = 'local') {
  const previewTicket = mode === 'local' ? undefined : capsule?.ticket
  invalidate()
  const cwd = $('target').value
  if (!cwd) return
  const current = revision
  timer = setTimeout(async () => {
    controller = new AbortController()
    status(mode === 'local' ? '核对工作区…' : '正在精炼…')
    try {
      const c = await api(
        'capsule',
        {
          sessions: selected.map(ref),
          cwd,
          taskType: draft.task,
          detail: draft.detail,
          previewTicket,
          customNextSteps:
            draft.plan === null ? undefined : draft.plan.split('\n').map((step) => ({ step, checked: true })),
          supplements: [draft.extra],
          pinnedTurns: draft.pins,
          historyId: previous?.id,
          refineMode: mode,
          customModel:
            mode === 'custom'
              ? {
                  baseUrl: $('url').value.trim(),
                  model: $('model').value.trim(),
                  apiKey: $('secret').value.trim(),
                }
              : undefined,
        },
        controller.signal,
      )
      if (current !== revision || !drawer.open) return
      if (
        c.cwd !== cwd ||
        c.sources.length !== selected.length ||
        !c.sources.every((s) => selected.some((t) => key(s) === key(t)))
      )
        throw Error('来源已变化，请重新选择')
      capsule = c
      draw(c)
    } catch (e) {
      if (current !== revision) return
      message(e.message)
      status('未能生成，调整后重试')
      const retry = document.createElement('button')
      retry.textContent = '　重新生成'
      retry.onclick = () => refresh()
      $('message').append(retry)
    }
  }, delay)
}
function draw(c) {
  $('editor').hidden = false
  $('branch').textContent = c.git.isGitRepo
    ? '分支 · ' + (c.branch || 'HEAD') + '　·　' + c.git.statusCount + ' 项变更'
    : '当前目录未检测到 Git 仓库'
  $('summary').innerHTML = `<h3>核心任务 · ${esc(c.task.label)}</h3><p>${esc(cleanText(c.executiveSummary.mission))}</p>`
  if (c.task.focus.length) {
    const focusRow = document.createElement('div')
    focusRow.className = 'chip-row'
    for (const f of c.task.focus)
      addRecallButton(focusRow, '查看 T' + f.turn + ' · ' + cleanText(f.text).slice(0, 26), f, f.turn, f.turn, 'chip')
    $('summary').append(focusRow)
  }
  if (draft.plan === null) $('plan').value = c.nextSteps.map((p) => p.step).join('\n')
  const checks = c.checks
  const flags = [
    checks.trimmed.length && '按需回查 ' + checks.trimmed.join('、'),
    c.capsuleTokens > checks.target && '超过档位参考值，已保留关键内容',
    checks.omitted && '省略 ' + checks.omitted + ' 项（含 ' + checks.missingRules + ' 条疑似约束）',
    checks.shortened && '缩短 ' + checks.shortened + ' 项',
    checks.unresolved && checks.unresolved + ' 项报错待核对',
    checks.branchChanged && '当前分支与原记录不同',
    checks.missingSourceLines && '存在损坏的日志行',
    checks.references && checks.references + ' 个来源仅供参考',
  ].filter(Boolean)
  $('checks').innerHTML =
    `<div class="checks-head"><b>交接检查</b><span class="checks-stat">保留 ${c.userConstraints.length} 项要求 · 引用 ${c.pinnedTurns.length} 条</span></div>` +
    (flags.length
      ? `<div class="check-tags">${flags.map((f) => `<span class="check-tag">${esc(f)}</span>`).join('')}</div>`
      : '')
  if (checks.omissions.length) {
    const omitRow = document.createElement('div')
    omitRow.className = 'chip-row'
    for (const o of checks.omissions.slice(0, 8))
      addRecallButton(omitRow, '核对 T' + o.turn, o, o.turn, o.turn, 'chip')
    $('checks').append(omitRow)
  }
  $('rules').innerHTML = [
    ...c.userConstraints.map((u) => 'T' + u.turn + ' · ' + cleanText(u.text)),
    ...c.executiveSummary.progress.map((p) => cleanText(p.text)),
  ]
    .map((t) => '<p>' + esc(t) + '</p>')
    .join('')
  $('git').textContent =
    [
      ...c.git.statusLines,
      c.git.diffExcerpt,
      ...c.projectInstructions.map((i) => i.file + '\n' + i.excerpt),
      c.projectLessons?.content,
      c.detectedSkills.length ? 'Skill 引用 · ' + c.detectedSkills.join(', ') : '',
    ]
      .filter(Boolean)
      .join('\n\n') || '未发现变更或规范'
  $('md').textContent = c.markdown
  $('outbound').textContent = JSON.stringify(c.refinementPreview, null, 2)
  $('phases').replaceChildren()
  for (const m of c.milestones)
    addRecallButton($('phases'), cleanText(m.topic), m, m.startTurn, m.endTurn, 'phase', m.range)
  $('pins').innerHTML = draft.pins
    .map((p, i) => `<button class="pin-chip" data-remove="${i}"><span>已引用 ${esc(names[p.agent] || p.agent)} T${p.turn}</span><span class="pin-x">×</span></button>`)
    .join('')
  $('launch').textContent = c.canDirectLaunch
    ? previous
      ? '确认并增量接力 →'
      : '确认并开始接力 →'
    : '复制交接文档'
  const savingsText = c.savingsPct > 0 ? ` · 省 ${c.savingsPct}%` : ''
  status(
    (c.refinement.applied ? '模型精炼' : '本地规则') +
      ' · 约 ' +
      c.capsuleTokens.toLocaleString() +
      ' tok' +
      savingsText,
  )
  message(
    c.refinement.fallbackReason ? '模型精炼未生效，当前使用本地结果。' + c.refinement.fallbackReason : '',
  )
  lock(false)
  if (!$('plan').value.trim()) {
    $('launch').disabled = true
    status('请填写下一步')
  }
}
for (const id of ['url', 'model', 'secret'])
  $(id).oninput = () => {
    if ($('target').value && (!capsule || capsule.refinement.applied)) refresh(250)
  }
for (const id of ['plan', 'extra', 'detail', 'task'])
  $(id).oninput = () => {
    if (!$('target').value) return
    draft[id] = $(id).value
    refresh(id === 'plan' || id === 'extra' ? 300 : 0)
  }
$('resetDraft').onclick = () => {
  draft.plan = null
  refresh()
}
$('engine').onchange = () => {
  $('remote').hidden = $('engine').value === 'local'
  $('custom').hidden = $('engine').value !== 'custom'
  if ($('target').value) refresh()
}
$('refine').onclick = () => {
  if (
    $('engine').value === 'custom' &&
    (!/^https?:\/\/[^/]+/.test($('url').value) || !$('model').value.trim())
  )
    return message('请填写服务地址与模型名')
  refresh(0, $('engine').value)
}

function addRecallButton(el, label, s, startTurn, endTurn, variant = 'chip', rangeLabel = '') {
  const b = document.createElement('button')
  b.type = 'button'
  if (variant === 'phase') {
    b.className = 'phase-btn'
    b.innerHTML = `<span class="phase-range">T${esc(rangeLabel || `${startTurn}-${endTurn}`)}</span><span class="phase-topic">${esc(label)}</span><span class="phase-go">回查 →</span>`
  } else {
    b.className = 'chip-btn'
    b.textContent = label
  }
  b.onclick = () => {
    $('recall').open = true
    recall({ sessions: [ref(s)], startTurn, endTurn, dialogueOnly: !$('tools').checked })
    $('recall').scrollIntoView({ block: 'nearest' })
  }
  el.append(b)
}
async function recall(params) {
  const version = ++recallVersion
  const box = $('matches')
  box.innerHTML = '<div class="muted" style="padding:10px 0;">检索中…</div>'
  try {
    const r = await api('recall', { ...params, limit: 8 })
    if (version !== recallVersion) return
    const skip = params.skip || 0
    const roleName = (t) =>
      t.role === 'user' ? '你的要求' : t.role === 'assistant' ? 'Agent 回复' : t.tool ? `${t.role} / ${t.tool}` : t.role
    box.innerHTML =
      `<div class="match-summary">共 ${r.totalMatches} 条匹配${r.returned ? `（当前展示 ${skip + 1}–${skip + r.returned} 条）` : ''}</div>` +
      r.turns
        .map((t, i) => {
          const isDialogue = t.role === 'user' || t.role === 'assistant'
          return `<div class="match-card">
            <div class="match-head">
              <div class="match-meta">
                <span class="match-badge">${esc(names[t.agent] || t.agent)}</span>
                <span class="match-turn">T${t.turn} · ${esc(roleName(t))}</span>
                <span class="muted">${t.offset + 1}–${t.offset + t.text.length} / ${t.totalChars} 字</span>
              </div>
              <div class="match-actions">
                ${t.offset ? '<button type="button" class="mini-btn" data-prev="' + i + '">上一段</button>' : ''}
                ${t.nextOffset ? '<button type="button" class="mini-btn" data-next="' + i + '">下一段</button>' : ''}
                <button type="button" class="mini-btn mini-btn-accent" data-pin="${i}">＋ 补进文档</button>
              </div>
            </div>
            <pre class="match-body ${isDialogue ? 'is-dialogue' : ''}">${esc(t.text)}</pre>
          </div>`
        })
        .join('') +
      (skip || skip + r.returned < r.totalMatches
        ? `<div class="pager-row">${skip ? '<button type="button" class="btn btn-sm" data-page="-8">← 上一页</button>' : '<span></span>'}${skip + r.returned < r.totalMatches ? '<button type="button" class="btn btn-sm" data-page="8">下一页 →</button>' : ''}</div>`
        : '')
    box.onclick = (e) => {
      if (e.target.tagName !== 'BUTTON' || version !== recallVersion) return
      const a = e.target.dataset
      if (a.page) return recall({ ...params, skip: skip + Number(a.page) })
      const t = r.turns[+(a.pin ?? a.next ?? a.prev)]
      if (a.pin !== undefined) {
        if (!draft.pins.some((p) => key(p) === key(t) && p.turn === t.turn && p.offset === t.offset)) {
          draft.pins.push({ ...ref(t), turn: t.turn, offset: t.offset })
          refresh()
        }
        e.target.textContent = '已补入'
      } else
        recall({
          sessions: [ref(t)],
          startTurn: t.turn,
          endTurn: t.turn,
          offset: a.prev !== undefined ? Math.max(0, t.offset - 3000) : t.nextOffset,
        })
    }
    box.scrollIntoView({ block: 'nearest' })
  } catch (e) {
    if (version === recallVersion) box.textContent = e.message
  }
}
$('pins').onclick = (e) => {
  const btn = e.target.closest('[data-remove]')
  if (btn) {
    draft.pins.splice(+btn.dataset.remove, 1)
    refresh()
  }
}
$('search').onclick = () =>
  recall({
    query: $('query').value.trim(),
    sessions: selected.filter((s) => !s.cwd || s.cwd === $('target').value).map(ref),
    dialogueOnly: !$('tools').checked,
  })
$('tools').onchange = () => $('search').click()
$('query').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.isComposing) $('search').click()
}
$('more').onclick = () => menu($('actions').hidden)
drawer.addEventListener('click', (e) => {
  if (!e.target.closest('#more')) menu(false)
})
$('preview').onclick = () => {
  $('doc').open = true
  $('doc').scrollIntoView({ block: 'nearest' })
}
async function copy() {
  if (!capsule) return
  try {
    await navigator.clipboard.writeText(capsule.markdown)
    status('已复制交接文档')
  } catch {
    $('preview').click()
    status('请在文档中手动复制')
  }
}
$('copy').onclick = copy
$('download').onclick = () => {
  if (!capsule) return
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([capsule.markdown], { type: 'text/markdown;charset=utf-8' }))
  a.download = 'dsh-handoff-' + Date.now() + '.md'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
$('lesson').onclick = () => {
  if (!capsule) return
  $('lessonPath').textContent = capsule.cwd + '/.dsh/takeover-lessons.md'
  $('lessonMsg').textContent = ''
  $('lessons').value = [
    draft.extra,
    ...(capsule.executiveSummary.keyDecisions || []),
    ...capsule.toolTrajectory.filter((t) => t.recovery).map((t) => t.summary),
  ]
    .filter(Boolean)
    .join('\n')
  $('card').showModal()
}
$('closeCard').onclick = () => $('card').close()
$('save').onclick = async () => {
  if (!capsule) return
  $('save').disabled = true
  const rev = revision
  try {
    const saved = await api('lessons', {
      cwd: capsule.cwd,
      title: capsule.executiveSummary.mission,
      lessons: $('lessons').value.split('\n'),
      skills: capsule.detectedSkills,
      sourceSession: selectionString(),
    })
    if (rev === revision) {
      $('card').close()
      refresh()
      status('保存 ' + saved.addedCount + ' 条经验')
    }
  } catch (e) {
    $('lessonMsg').textContent = e.message
  } finally {
    $('save').disabled = false
  }
}
function selectionString() {
  return selected.map((s) => s.agent + ' / ' + s.sessionId).join(', ')
}
function reveal(sessionId) {
  if (window === parent) return Promise.resolve(false)
  return new Promise((resolve) => {
    const requestId = crypto.randomUUID()
    const finish = (ok) => {
      clearTimeout(timeout)
      window.removeEventListener('message', onResult)
      resolve(ok)
    }
    const timeout = setTimeout(() => finish(false), 3000)
    function onResult(e) {
      if (
        e.origin === location.origin &&
        e.source === parent &&
        e.data?.type === 'dsh-takeover:launch-result' &&
        e.data.requestId === requestId
      )
        finish(e.data.ok)
    }
    window.addEventListener('message', onResult)
    parent.postMessage({ type: 'dsh-takeover:launch', sessionId, requestId }, location.origin)
  })
}
$('launch').onclick = async () => {
  if (!capsule || sending || $('launch').disabled) return
  if (!capsule.canDirectLaunch) return copy()
  const c = capsule
  sending = true
  lock(true)
  $('body').inert = true
  $('close').disabled = true
  status('正在派发…')
  try {
    const r = await api('launch', {
      ticket: c.ticket,
      cwd: c.cwd,
      markdown: c.markdown,
      title: c.executiveSummary.mission.slice(0, 48),
    })
    if (!r.launched || !r.autoSent || !r.sessionId) {
      status(r.error || '尚未确认入队')
      if (r.sessionId) {
        message('已创建会话 ' + r.sessionId + '。重试将复用该会话。')
        $('launch').textContent = '重试派发'
      }
      return
    }
    drafts.delete(draftKey)
    picked.clear()
    status('已入队 · ' + r.sessionId)
    capsule = null
    if (!r.warning && (await reveal(r.sessionId).catch(() => false))) drawer.close()
    else {
      message((r.warning || '任务已入队，请在 DSH 打开会话') + ' ' + r.sessionId)
      $('body').inert = true
    }
    if (!drawer.open) await load()
    else drawer.addEventListener('close', load, { once: true })
  } catch (e) {
    status('未确认入队')
    message(e.message + '　请检查目标会话或重新生成。')
    const button = document.createElement('button')
    button.textContent = '重新生成'
    button.onclick = () => refresh()
    $('message').append(button)
  } finally {
    sending = false
    $('close').disabled = false
    if (capsule) {
      $('body').inert = false
      lock(false)
    }
  }
}
drawer.addEventListener('close', () => {
  $('body').inert = false
})
function receiptStatusLabel(receipt) {
  if (receipt.status === 'running' && receipt.toolRunning) return '工具运行中'
  if (receipt.status === 'stalled') {
    return receipt.stallReason === 'first_step' ? '疑似卡住 · 未开始' : '疑似卡住 · 无进展'
  }
  return receiptLabels[receipt.status] || receipt.status || '未知'
}
function receiptBlock(receipt) {
  if (!receipt) return ''
  const bits = [
    `<span class="receipt-badge receipt-${esc(receipt.status)}">${esc(receiptStatusLabel(receipt))}</span>`,
    `<span>${esc(formatDuration(receipt.elapsedMs))}</span>`,
  ]
  if (receipt.timeToFirstStepMs != null) {
    bits.push(`<span>首步 ${esc(formatDuration(receipt.timeToFirstStepMs))}</span>`)
  }
  if (receipt.toolCallCount) bits.push(`<span>工具 ${receipt.toolCallCount}</span>`)
  if (receipt.recallCalls) bits.push(`<span>回查 ${receipt.recallCalls}</span>`)
  if (receipt.usage?.totalTokens) bits.push(`<span>tok ${esc(formatTokens(receipt.usage.totalTokens))}</span>`)
  const extras = []
  if (receipt.status === 'stalled') {
    const reason = receipt.stallReason === 'first_step' ? '尚未开始执行' : '长时间无新进展'
    extras.push(
      `<p class="receipt-hint warn-text">${reason} · 已等待 ${esc(formatDuration(receipt.stalledForMs))}</p>`,
    )
  }
  if (receipt.status === 'error' && receipt.lastError) {
    extras.push(`<p class="receipt-hint error-text">${esc(receipt.lastError)}</p>`)
  }
  if (receipt.status === 'turn_completed' && receipt.lastTurnEndReason && receipt.lastTurnEndReason !== 'completed') {
    extras.push(`<p class="receipt-hint muted">结束原因：${esc(receipt.lastTurnEndReason)}</p>`)
  }
  if (receipt.assistantPreview) {
    extras.push(`<p class="receipt-preview">${esc(receipt.assistantPreview)}</p>`)
  }
  return `<div class="receipt-row">${bits.join('')}</div>${extras.join('')}`
}
function renderHistory() {
  $('entries').innerHTML =
    history
      .map((h, i) => {
        const receipt = receipts.find((item) => item.historyId === h.id)
        return `<section><b>${esc(h.cwd)}</b><p>${esc(new Date(h.at).toLocaleString())} · ${h.incremental ? '增量' : '完整'} · ${h.sources.length} 条来源</p>
    <p>DSH · ${esc(h.sessionId)}</p><p>${esc(h.sources.map((s) => s.agent + ' ' + s.sessionId + ' · ' + s.count + ' 条').join(' ／ '))}</p>
    ${receiptBlock(receipt)}
    ${window !== parent ? '<button data-open="' + i + '">打开 DSH 会话</button>' : ''}
    ${direct && h.sources.length === 1 ? '<button data-delta="' + i + '">检查增量</button>' : ''}</section>`
      })
      .join('') || '<p>本机还没有已确认入队的记录。</p>'
}
async function refreshReceipts() {
  const result = await api('receipts')
  receipts = result.receipts || []
  if ($('log').open) renderHistory()
}
$('history').onclick = async () => {
  try {
    await refreshReceipts()
  } catch {
    // Show the last known receipts if the live refresh is unavailable.
  }
  renderHistory()
  $('log').showModal()
}
$('entries').onclick = async (e) => {
  const b = e.target.dataset
  if (b.open !== undefined) {
    if (await reveal(history[+b.open].sessionId)) $('log').close()
    else e.target.textContent = '未能打开，请在 DSH 查找'
  }
  if (b.delta !== undefined) {
    const h = history[+b.delta],
      s = data.find((x) => key(x) === key(h.sources[0]))
    if (!s || (s.cwd && s.cwd !== h.cwd)) {
      e.target.textContent = '来源暂不可用'
      return
    }
    $('log').close()
    openDrawer([s], h)
  }
}
$('closeLog').onclick = () => $('log').close()
$('wipe').onclick = async () => {
  if (confirm('仅清除接力历史、回执与增量检查点，保留原会话。确定继续？')) {
    try {
      await api('history/clear', {})
      $('log').close()
      await load()
    } catch (e) {
      $('entries').textContent = e.message
    }
  }
}
setInterval(() => {
  if (document.visibilityState !== 'visible') return
  if (!receipts.some(receiptActive)) return
  refreshReceipts().catch(() => {})
}, 5000)
load()
