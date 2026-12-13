'use strict'
// `sintbot browser link`: a turn asks the running console for a one-time link
// that lets a person take over one page of the robot browser (a sign-in, a
// code, a slider, a QR scan), and with --send puts a takeover card in its
// Feishu group. The link is made by the console (src/ui/browserroutes.js):
// only a request from this machine that carries the console's key for this
// run (SBOT_UI_KEY, given to its turns), or an admin, may make one. Anywhere
// else (Slack, a local conversation) the link is printed and the turn puts
// it in its reply.
// `sintbot browser site add|remove|list`: an address that opens only while
// signed in is kept, and looked at once a day (src/botbrowsersites.js); a
// sign-in that is gone is told once to the conversation that asked. Asked of
// the console like a link, with the same key.
// `sintbot browser wake`: the robot browser runs only while it is used; a
// script that drives it starts it first and gets its address
// (src/botbrowserjob.js, the handle in SBOT_BROWSER_HANDLE).
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { parseArgs } = require('node:util')

const USAGE = 'Usage: sintbot browser link [--tab <part of the page address or title>] [--send] [--minutes <n>] [--json]\n' +
  '       sintbot browser wake [--json]\n' +
  '       sintbot browser site add <address of a page that opens only while signed in>\n' +
  '       sintbot browser site remove <address>\n' +
  '       sintbot browser site list [--json]\n'

class BrowserLinkError extends Error {}
const refuse = message => { throw new BrowserLinkError(message) }

// Requests to the console on this machine: plain http straight to the
// loopback address, never through a proxy the environment names (the key
// would leave this machine with it), no redirect followed. Shaped as much of
// fetch as is used here. The wait outlasts the browser's own start (a link
// is made only once it answers).
function localFetch(url, { method = 'GET', headers = {}, body = '', timeoutMs = 45_000 } = {}) {
  const http = require('node:http')
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(url) } catch { return reject(new Error('bad console address')) }
    if (u.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname)) return reject(new Error('the console address is not on this machine'))
    const req = http.request(u, { method, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, agent: false, timeout: timeoutMs }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', c => { text += c })
      res.on('error', reject)
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode,
        json: async () => JSON.parse(text) }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

async function mint(base, key, { tab, minutes }, fetchImpl = localFetch) {
  let resp
  try {
    // X-Sbot-Local: the console takes a link request from this machine only
    // with its key for this run (a web page here cannot send a header across
    // origins, and does not know the key).
    resp = await fetchImpl(base + '/api/browser/link', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sbot-Local': key },
      body: JSON.stringify({ ...(minutes > 0 ? { minutes } : {}), ...(tab ? { tab } : {}) }) })
  } catch (error) {
    refuse(`连不上控制台(${base}):${error?.message || error}`)
  }
  const out = await resp.json().catch(() => ({}))
  if (!resp.ok) refuse(out.error || `控制台返回 HTTP ${resp.status}`)
  return out
}

async function attach(base, key, id, card, fetchImpl = localFetch) {
  try {
    await fetchImpl(base + '/api/browser/link/attach', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sbot-Local': key }, body: JSON.stringify({ id, card }) })
  } catch {}
}

// The card, with a picture of the page when one can be taken; a picture that
// cannot be taken or uploaded leaves the card without it.
async function sendCard(link, { env, feishuContext, feishu, cdp, log }) {
  const { chatId, red, client } = feishuContext({}, { env })
  let imgKey = null
  const browserUrl = env.SBOT_BROWSER_URL
  if (link.target && browserUrl) {
    const tmp = path.join(os.tmpdir(), `sintbot-takeover-${process.pid}-${Date.now()}.jpg`)
    try {
      const shot = await cdp.captureTarget(browserUrl, link.target, { maxWidth: 640 })
      fs.writeFileSync(tmp, Buffer.from(shot.data, 'base64'), { mode: 0o600 })
      imgKey = await feishu.uploadImage(client, tmp)
    } catch (error) { log(`  (no picture of the page: ${error?.message || error})`) } finally { try { fs.unlinkSync(tmp) } catch {} }
  }
  const { buildTakeoverCard } = require('./platform/takeovercard')
  const card = buildTakeoverCard({ url: link.url, pageTitle: link.pageTitle, pageUrl: link.pageUrl, imgKey, minutes: link.minutes, reach: link.reach, redact: red })
  const sent = await feishu.sendChatCard(client, chatId, card)
  if (!sent) refuse('发卡失败:飞书没有返回消息 id')
  return { chatId, sent, withImage: !!imgKey }
}

// Asks the console to keep, drop or list the sign-ins kept watch of.
async function sites(base, key, payload, fetchImpl = localFetch) {
  let resp
  try {
    // Keeping an address starts the browser and waits for its page: longer than a link takes.
    resp = await fetchImpl(base + '/api/robot-browser/sites', { method: 'POST', timeoutMs: SITE_WAIT_MS,
      headers: { 'Content-Type': 'application/json', 'X-Sbot-Local': key }, body: JSON.stringify(payload) })
  } catch (error) {
    if (payload.action === 'add' && /timeout/i.test(String(error?.message || ''))) refuse('页面打开得太慢，还没有结果；稍后运行 site list 看有没有登记上')
    refuse(`连不上控制台(${base}):${error?.message || error}`)
  }
  const out = await resp.json().catch(() => ({}))
  if (!resp.ok) refuse(out.error || `控制台返回 HTTP ${resp.status}`)
  return out
}
const SITE_WAIT_MS = 120_000
const SITE_WHY = {
  url: '这不是一个 http 或 https 开头的页面地址',
  full: '登记的站点已经满了，先用 site remove 取消不用的',
  load: '这个页面没有打开，没有登记；稍后再试',
}

// What a script is told when the browser cannot be woken.
const WAKE_WHY = {
  off: '机器人浏览器没有打开(在控制台「设置」里打开)',
  foreign: '机器人浏览器的端口被别的程序占着,现在用不了;请管理员在控制台「设置」里查看',
  start: '机器人浏览器没能按时启动,稍后再试',
}

async function runBrowserAction(argv, { env = process.env, out = process.stdout, err = process.stderr, fetchImpl = localFetch,
  feishuContext = require('./feishucli').feishuContext, feishu = require('./platform/feishu'), cdp = require('./cdp'),
  wake = handle => require('./botbrowserjob').wake(handle) } = {}) {
  const [action, ...rest] = argv
  if (!action || ['--help', '-h'].includes(action) || rest.some(a => a === '--help' || a === '-h')) { out.write(USAGE); return 0 }
  if (action === 'wake') {
    const { values } = parseArgs({ args: rest, allowPositionals: false, options: { json: { type: 'boolean' } } })
    const handle = String(env.SBOT_BROWSER_HANDLE || '')
    const r = handle ? await wake(handle) : { ok: false, reason: 'off' }
    if (values.json) { out.write(JSON.stringify(r.ok ? { ok: true, url: r.url } : { ok: false, reason: r.reason }) + '\n'); return r.ok ? 0 : 1 }
    if (!r.ok) refuse(WAKE_WHY[r.reason] || WAKE_WHY.start)
    out.write(r.url + '\n')
    return 0
  }
  if (action === 'site') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: 'boolean' } } })
    const [verb, address] = positionals
    if (!['add', 'remove', 'list'].includes(verb) || (verb !== 'list' && !address) || positionals.length > (verb === 'list' ? 1 : 2)) refuse(USAGE)
    const base = String(env.SBOT_UI_URL || '').replace(/\/+$/, '')
    const key = String(env.SBOT_UI_KEY || '')
    if (!base || !key) refuse('这台电脑的控制台没有开启，登录检查用不了')
    const r = await sites(base, key, { action: verb, ...(verb === 'list' ? {} : { url: address }),
      ...(verb === 'add' && env.SBOT_CHAT_ID ? { chat: String(env.SBOT_CHAT_ID) } : {}) }, fetchImpl)
    if (values.json) { out.write(JSON.stringify(r) + '\n'); return r.ok ? 0 : 1 }
    if (!r.ok) refuse(SITE_WHY[r.reason] || WAKE_WHY[r.reason] || WAKE_WHY.start)
    if (verb === 'list') {
      if (!r.sites.length) { out.write('还没有登记的站点\n'); return 0 }
      const tz = env.TZ || undefined
      for (const site of r.sites) {
        const at = site.atMs ? new Date(site.atMs).toLocaleString('zh-CN', { timeZone: tz, hour12: false }) : '还没检查过'
        out.write(`${site.state === 'out' ? '掉了' : '登着'}\t${site.name}\t上次检查 ${at}\t${site.url}\n`)
      }
      return 0
    }
    if (verb === 'remove') { out.write(r.removed ? '已取消登记\n' : '没有登记过这个地址\n'); return 0 }
    out.write(`已登记：${r.name}\n打开后落在 ${r.base}\n以后每天早上检查一次，登录掉了会在这里提醒一次。如果上面不是登录后的页面，说明此刻没有登录：登录后再登记一次。\n`)
    return 0
  }
  if (action !== 'link') refuse(`${action} is not a browser action\n${USAGE}`)
  const { values } = parseArgs({ args: rest, allowPositionals: false, options: {
    tab: { type: 'string' }, send: { type: 'boolean' }, minutes: { type: 'string' }, json: { type: 'boolean' } } })
  const base = String(env.SBOT_UI_URL || '').replace(/\/+$/, '')
  const key = String(env.SBOT_UI_KEY || '')
  if (!base || !key) refuse('这台电脑的控制台没有开启，做不了接管链接：请管理员在机器人浏览器窗口里完成这一步')
  const minutes = Number(values.minutes) > 0 ? Number(values.minutes) : 0
  const link = await mint(base, key, { tab: String(values.tab || '').trim(), minutes }, fetchImpl)
  if (values.send) {
    if (env.SBOT_PLATFORM && env.SBOT_PLATFORM !== 'feishu') {
      refuse('--send 只在飞书群里能发卡；这里请去掉 --send，把链接和说明写进回复')
    }
    // A link only this computer opens is no use to the group: no card.
    if (link.reach === 'local') {
      refuse('控制台只在这台电脑上能打开，接管链接发到群里别人也打不开：请说明卡在哪个页面，请管理员在这台电脑上完成这一步')
    }
    const { chatId, sent, withImage } = await sendCard(link, { env, feishuContext, feishu, cdp, log: line => err.write(line + '\n') })
    // The console turns the card over when someone claims the link, ends, or it expires.
    await attach(base, key, link.id, { cardId: sent.cardId, chatId, pageTitle: link.pageTitle, pageUrl: link.pageUrl, minutes: link.minutes }, fetchImpl)
    if (values.json) out.write(JSON.stringify({ ...link, sent: true, msgId: sent.msgId, cardId: sent.cardId, withImage }) + '\n')
    else err.write(`接管卡已发到群${withImage ? '（带页面截图）' : ''}；${link.minutes} 分钟内有效，只能打开一次。\n`)
    return 0
  }
  if (values.json) { out.write(JSON.stringify(link) + '\n'); return 0 }
  out.write(String(link.url || '') + '\n')
  const reach = link.reach === 'public' ? '' : link.reach === 'lan'
    ? '；这是局域网地址，同一网络里的电脑和手机才打得开'
    : '；控制台只在这台电脑上开着，这条链接只有这台电脑自己打得开'
  err.write(`${link.minutes} 分钟内有效，只能打开一次${link.target ? '，只对应这一个页面' : ''}${reach}。\n`)
  return 0
}

module.exports = { runBrowserAction, BrowserLinkError, USAGE, localFetch }
