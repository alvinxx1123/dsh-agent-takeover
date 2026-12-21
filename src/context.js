import { isTrivialContinuation, stripAttachmentBoilerplate } from './parsers.js'
import { redactSensitiveText as mask } from './privacy.js'

const profiles = {
  research: [
    '论文与研究',
    /论文|导师|消融|投稿|审稿|文献|manuscript|latex|reviewer/i,
    '核对导师或审稿意见、引用、实验依据与未验证结论，保留原始数据。',
  ],
  career: [
    '求职与简历',
    /面试|岗位|简历|求职|resume\b|interview/i,
    '核对目标岗位、经历证据和修改意见，不编造经历或数字。',
  ],
  data: [
    '数据分析',
    /数据分析|数据集|训练参数|dataset|dataframe|pandas/i,
    '记录数据版本、参数、指标口径与复现步骤，区分观测和推断。',
  ],
  design: [
    '产品设计',
    /交互|原型|界面|设计稿|UI设计|figma|prototype/i,
    '核对用户路径、设计决定、响应式布局与未验收状态。',
  ],
  code: [
    '软件开发',
    /代码|重构|调试|修复|测试|构建|接口|debug|test|build|fix|implement/i,
    '核对当前分支、工作区改动、失败用例和验证结果，保护已有改动。',
  ],
  general: ['通用任务', /./, '优先核对最近的目标、范围、待办与交付要求。'],
}
export const taskTypes = Object.fromEntries(Object.entries(profiles).map(([k, v]) => [k, v[0]]))
export function taskProfile(text, requested) {
  const id = Object.hasOwn(profiles, requested)
    ? requested
    : Object.keys(profiles).find((k) => profiles[k][1].test(text)) || 'general'
  const [label, , guide] = profiles[id]
  return { id, label, guide }
}

export function describeSession(session) {
  const plan = session.latestPlan?.find((p) => !['completed', 'done'].includes(p.status))?.step
  const clean = (value) =>
    mask(stripAttachmentBoilerplate(value || ''))
      .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+|\[(?:code|image)\]|^\s*#+\s*/gi, ' ')
      .replace(/^[\s；，。、:：-]+/, '')
      .replace(/\s+/g, ' ')
      .trim()
  const recent = session.turns.findLast((t) => t.role === 'user' && !isTrivialContinuation(t.text))
  const candidates = [clean(session.preview), clean(plan), clean(recent?.text)]
  const title =
    candidates.find((v) => v && !isTrivialContinuation(v) && v.length <= 50) ||
    candidates
      .find(Boolean)
      ?.split(/[。！？\n]/)[0]
      .slice(0, 50) ||
    clean(session.touchedFiles?.at(-1)) ||
    '未命名会话'
  const last = session.turns.findLast((t) => t.role === 'assistant')
  const next = clean(plan || last?.text.match(/(?:下一步|接下来|next step)[：:\s]+([^\n]+)/i)?.[1])
  return {
    title,
    hint: (next ? '下一步 · ' + next : clean(last?.text) || clean(recent?.text) || '打开查看来源').slice(
      0,
      100,
    ),
  }
}

const hardRule =
  /必须|禁止|只允许|仅限|不得|不要|不能|别改|只读|保留|务必|改为|更正|不允许|避免|先别|must\b|never\b|do not|don't|only\b|instead\b|avoid\b|without\b|preserve\b/i

// Keep the original and latest goals, then the newest explicit constraints before ordinary discussion.
export function selectConstraints(items, profile) {
  const last = items.at(-1)
  const rules = items.filter((u) => hardRule.test(u.text))
  const priority = new Set(
    [items[0], last, ...rules.slice().reverse(), ...items.slice().reverse()].filter(Boolean),
  )
  const selected = new Set([...priority].slice(0, profile.maxUserConstraints))
  const omitted = items.filter((u) => !selected.has(u))
  return {
    kept: items
      .filter((u) => selected.has(u))
      .map((u) => {
        if (u.text.length <= profile.userCharLimit) return u
        const important = u.text
          .split(/[\n。！？!?]+/)
          .filter((t) => hardRule.test(t))
          .join('。')
        const excerpt = important ? important.slice(-Math.floor(profile.userCharLimit * 0.6)) : ''
        const text = u.text.slice(0, profile.userCharLimit - excerpt.length - 8) + ' … ' + excerpt
        return { ...u, text, shortened: true }
      }),
    omitted,
    missingRules: rules.filter((u) => !selected.has(u)).length,
  }
}

export function isReadOnly(tool, text) {
  if (
    /^(?:read|view|get|list|ls|cat|find|glob|grep|search|inspect|stat|fetch|web_search|takeover_list)/i.test(
      tool,
    )
  )
    return true
  if (!/bash|shell|exec|command/i.test(tool)) return false
  let cmd = text
  try {
    const obj = JSON.parse(text)
    cmd = obj.cmd || obj.command || ''
  } catch {}
  return (
    typeof cmd === 'string' &&
    !/[;&|>\n]/.test(cmd) &&
    /^\s*(?:ls|cat|pwd|head|tail|rg|grep|git\s+(?:status|diff|log))\b/.test(cmd)
  )
}

export function evidence(sessions) {
  const events = []
  const pending = []
  for (const s of sessions) {
    const calls = new Map(),
      failures = new Map()
    for (const t of s.turns) {
      if (t.role === 'tool_call' && t.callId) calls.set(t.callId, t)
      const call = t.role === 'tool_output' && t.callId ? calls.get(t.callId) : null
      const tool = call?.toolName || t.toolName || 'error'
      const failed = t.isError || t.role === 'error'
      if (!failed && !t.toolName && t.role !== 'tool') continue
      const action = call?.text || t.text || ''
      const key =
        call && !action.includes('[truncated ')
          ? JSON.stringify([tool, action])
          : t.command
            ? JSON.stringify([tool, t.command])
            : ''
      const proven =
        key &&
        !failed &&
        (t.role === 'tool_output' || t.role === 'tool') &&
        /(?:exit(?:ed with)? code[:\s]+0\b|^PASS\b|tests? passed\b|build success|\b0 failed\b)/im.test(t.text)
      const recovery = Boolean(proven && failures.has(key))
      if (!failed && !recovery && isReadOnly(tool, action)) continue
      const step = {
        sessionId: s.sessionId,
        agent: s.agent,
        turn: t.index,
        tool,
        ok: !failed,
        call: t.role === 'tool_call',
        recovery,
        summary: mask(
          String(t.text || '')
            .replace(/\s+/g, ' ')
            .slice(0, 160),
        ),
      }
      if (
        failed &&
        !(t.index !== s.turns.at(-1)?.index && /429|rate.limit|context length|quota.exceeded/i.test(t.text))
      )
        failures.set(key || '#' + t.index, step)
      if (recovery) {
        step.recoveredTurn = failures.get(key).turn
        failures.delete(key)
      }
      events.push(step)
    }
    pending.push(...failures.values())
  }
  return { events, pending }
}

const focusPatterns = {
  research: [
    /导师|审稿|reviewer/i,
    /基线|对照|消融|实验|实验组|baseline|ablation/i,
    /参考文献|引用|doi\b|citation|bibtex/i,
  ],
  career: [/岗位|职位|JD\b|职位描述/i, /项目经历|经历|实习|工作经验|impact/i, /面试|追问|复盘|interview/i],
  design: [
    /交互|流程|路径|prototype/i,
    /布局|断点|分辨率|像素|\d+px/i,
    /可访问|无障碍|验收|键盘|accessibility/i,
  ],
  data: [
    /数据集|版本|dataset|训练集|验证集/i,
    /参数|随机种子|学习率|epoch|batch|seed/i,
    /指标|精度|准确率|置信|auc\b|accuracy/i,
  ],
  code: [/分支|worktree|branch/i, /回归|测试|验证|pytest|npm test/i, /接口|兼容|依赖|schema|migration/i],
  general: [/验收|交付|截止|deadline|deliverable/i, /更正|改为|instead|决定|decision/i],
}

// Extractive anchors keep a source pointer for each task-specific signal.
// Prefer the user's own evidence and the most recent mention of a given topic.
export function focusFor(task, users, assistants) {
  const ordered = [...users.slice().reverse(), ...assistants.slice(-20).reverse()]
  const seen = new Set(),
    result = []
  for (const pattern of focusPatterns[task.id]) {
    for (const t of ordered) {
      const pos = t.text.search(pattern)
      if (pos < 0) continue
      const text = mask(
        t.text
          .slice(Math.max(0, pos - 45), pos + 100)
          .replace(/\s+/g, ' ')
          .trim(),
      )
      if (!seen.has(text)) {
        seen.add(text)
        result.push({ agent: t.agent, sessionId: t.sessionId, turn: t.index, text, role: t.role || 'user' })
      }
      break
    }
  }
  return result
}
