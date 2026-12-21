const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createTakeoverHandler } from '../src/server.js'
import os from 'node:os'
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-browser-'))
console.log('Screenshots', root)
process.env.DSH_TAKEOVER_ADAPTERS = root + '/fixture-adapters.json'
process.env.HOME = root
process.env.DSH_TAKEOVER_CACHE_FILE = root + '/cache.json'
const codexRoot = root + '/sessions'
fs.mkdirSync(codexRoot)
const tasks = [
  '重构会话列表的筛选逻辑',
  '修复长日志关键词回查',
  '修订联邦学习论文实验部分',
  '为前端会话列表补充键盘导航',
  '补全增量缓存测试',
  '排查移动端导航溢出',
  '整理投稿材料清单',
  '更新本地开发指南',
]
const files = []
for (const [i, t] of tasks.entries()) {
  const cwd = root + '/' + ['sspOffer', 'agentrecall', 'iot-paper'][i % 3]
  fs.mkdirSync(cwd, { recursive: true })
  const records = [
    { type: 'session_meta', payload: { id: 'demo-' + i, cwd } },
    { role: 'user', content: t },
    { role: 'user', content: '保留现有搜索快捷键。' },
    {
      role: 'assistant',
      content: '已完成基本检查，下一步：' + ['验证切换后搜索条件保留', '核对尾部指针', '检查实验数据'][i % 3],
    },
  ]
  if (i === 0)
    records.push({
      type: 'response_item',
      payload: { type: 'function_call_output', output: 'log details '.repeat(1000) + 'TARGET_END' },
    })
  if (i % 2 === 0)
    records.push({ type: 'event_msg', payload: { type: 'error', message: '429 Too many requests' } })
  files.push(codexRoot + '/rollout-' + i + '.jsonl')
  fs.writeFileSync(files[i], records.map((s) => JSON.stringify(s)).join('\n') + '\n')
  const date = Date.now() / 1000 - 1200 * i
  fs.utimesSync(files[i], date, date)
}
const calls = []
const handler = createTakeoverHandler({
  codexRoot,
  claudeRoots: [],
  antigravityRoots: [],
  geminiTmpRoot: root + '/nosuch',
  historyFile: root + '/history.json',
  basePath: '/api/agent-takeover',
  hostCompleter: async () => ({
    text: '{"mission":"精炼过的任务","progress":[],"nextSteps":[],"keyDecisions":[]}',
  }),
  sessionLauncher: async (payload) => {
    calls.push(payload)
    return { launched: true, sessionId: payload.existingId || 'target-' + calls.length, autoSent: true }
  },
})
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  headless: true,
  args: ['--disable-background-networking'],
})
const page = await browser.newPage({ viewport: { width: 1053, height: 800 } })
page.setDefaultTimeout(4500)
const errors = []
page.on('pageerror', (e) => {
  errors.push(e.message)
  console.log(e.message)
})
page.on('console', (m) => {
  if (m.type() === 'error') console.log(m.text())
})
await page.route('**/*', async (r) => {
  const x = r.request(),
    url = new URL(x.url())
  if (url.host !== 'localhost') return r.abort()
  const body = x.postDataBuffer()
  const req = Readable.from(body ? [body] : [])
  req.url = url.pathname + url.search
  req.method = x.method()
  req.headers = { host: 'localhost' }
  let status = 200,
    headers,
    content
  await handler(req, {
    writeHead(n, h) {
      status = n
      headers = h
    },
    end(b) {
      content = b
    },
  })
  if (url.pathname.endsWith('/capsule') && JSON.parse(body).sessions[0].sessionId === 'demo-1')
    await new Promise((ok) => setTimeout(ok, 700))
  if (status >= 400) console.log(status, url.pathname, String(content).slice(0, 100))
  try {
    await r.fulfill({ status, headers, body: content })
  } catch {}
})
const click = (s) => page.click(s),
  ready = () => page.waitForSelector('#launch:enabled')
try {
  await page.goto('http://localhost/api/agent-takeover/ui')
  await page.waitForSelector('.line')
  for (const width of [375, 768, 1053, 1280, 1920]) {
    await page.setViewportSize({ width, height: 800 })
    console.log(
      'width',
      width,
      await page.evaluate(() => [
        document.documentElement.scrollWidth,
        [...document.querySelectorAll('.line')].filter((l) => l.getBoundingClientRect().bottom <= 800).length,
      ]),
    )
  }
  await page.setViewportSize({ width: 1053, height: 800 })
  await page.waitForTimeout(500)
  await page.screenshot({ path: root + '/home.png' })
  await click('[data-id="0"]')
  await ready()
  await page.screenshot({ path: root + '/panel.png' })
  await page.fill('#plan', '仅检查，不修改文件')
  assert(await page.isDisabled('#launch'))
  await ready()
  assert.match(await page.textContent('#md'), /仅检查，不修改文件/)
  await click('#close')
  await click('[data-id="1"]')
  assert(await page.isDisabled('#launch'))
  await click('#close')
  await click('[data-id="0"]')
  await ready()
  await page.waitForTimeout(750)
  assert.equal(await page.inputValue('#plan'), '仅检查，不修改文件')
  await page.selectOption('#detail', 'deep')
  await ready()
  await click('#recall summary')
  await page.check('#tools')
  await page.fill('#query', 'TARGET_END')
  await click('#search')
  await page.waitForSelector('[data-pin]')
  await click('[data-pin]')
  await ready()
  assert.match(await page.textContent('#md'), /TARGET_END/)
  await page.selectOption('#engine', 'host')
  await ready()
  await click('#refine')
  await ready()
  assert.match(await page.textContent('#summary'), /精炼过的任务/)
  assert.match(await page.textContent('#md'), /仅检查，不修改文件/)
  await click('#launch')
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已入队'))
  assert.equal(calls.length, 1)
  await click('#close')
  fs.appendFileSync(files[0], JSON.stringify({ role: 'user', content: '新增要求，改用本地缓存' }) + '\n')
  await click('#refresh')
  await page.waitForSelector('#refresh:enabled')
  await click('[data-id="0"]')
  await ready()
  await click('#delta')
  await ready()
  const doc = await page.textContent('#md')
  assert.match(doc, /新增要求/)
  assert.doesNotMatch(doc, /仅检查，不修改文件/)
  await click('#launch')
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已入队'))
  assert.equal(calls[1].existingId, 'target-1')
  await click('#close')
  await page.waitForSelector('#refresh:enabled')
  await page.check('[data-check="0"]')
  await page.check('[data-check="1"]')
  await click('#merge')
  assert(await page.isDisabled('#launch'))
  await page.selectOption('#target', { index: 1 })
  await ready()
  assert.match(await page.textContent('#md'), /仅供参考/)
  await click('#close')
  await click('#history')
  await page.waitForSelector('[data-delta]')
  await click('#closeLog')
  assert.deepEqual(errors, [])
  console.log('PASS browser')
} finally {
  await page.screenshot({ path: root + '/last.png' })
  await browser.close()
}
