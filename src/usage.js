'use strict'

// Per-provider account balance / plan usage — the numbers cc-hud surfaces, for
// the console. Server-side (keys never reach the browser), best-effort, cached
// 5 min. The host only moves bytes: which endpoint, which headers, how to render.
// **Every response body is judged by the binary core** (`usage_parse`, ABI 36):
// HTTP status + body → windows / balance / one of five error kinds. The host never
// re-reads a provider's JSON shape, so one rule set serves the console, /hud and
// the quota alert alike.
//
// Common rules (2026-11-12, cc-switch takeaways B1):
//   · 15 s per request · real HTTP status goes to the core (network error ⇒ null)
//   · `credentials` ⇒ the card shows「凭据失效」instead of going blank
//   · `transient`   ⇒ keep the last good value of that provider for 10 min
//   · `malformed` / `none` ⇒ null (nothing to show)
//   · a custom endpoint's `absent` / `unanswered` ⇒ the card has no usage (as one with no route): the
//     line it gave before goes, and it is asked again only after a pause (ABI 65)
//   · never log a response body or a key; the last-good cache is keyed by a key hash

const crypto = require('node:crypto')
const { usageParse } = require('./agent/privatecore')
const { quotaFor, forBase, hostOf } = require('./providers') // which quota recipe and host a stored endpoint has (src/providers.js)
const { cardEndpoint } = require('./endpointroute') // the endpoint a card's turns go to (its env first)

const CACHE = new Map() // provider name -> { val, ts }
const TTL = 5 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15_000
const LAST_GOOD_TTL_MS = 10 * 60 * 1000
const LAST_GOOD = new Map() // kind|endpoint asked|sha256(key)[:16] -> { val, result, ts } (a custom endpoint: the card's env one first)
// The facts behind each model card's line, for the overview's usage card (the
// built-in core's usage_view reads them as they are): provider name ->
// { print, usage, ts }. `print` ties them to the card's endpoint and key.
const FACTS = new Map()
// A custom endpoint (no entry in src/providers.js) is asked the Claude subscription usage shape at
// `{base}/api/oauth/usage` (a gateway of the user's own may answer it; usage_parse `claude/endpoint`, ABI 65).
// What an answer means is the core's (it is told whether the endpoint answered the shape before); how
// soon it is asked again is a cache: 6 hours after it said it has no such API, 10 minutes after it did
// not answer. A new key or endpoint is asked at once, and so is a card whose refresh is pressed.
const ENDPOINT_PAUSE = new Map() // endpoint|sha256(key)[:16] -> { until, parsed }
const ENDPOINT_SEEN = new Set() // endpoint|sha256(key)[:16] that answered the Claude shape
// The official Anthropic endpoint: an API key there has no usage route (the subscription one wants a sign-in).
const NO_USAGE_HOSTS = new Set(['api.anthropic.com'])
const ABSENT_PAUSE_MS = 6 * 60 * 60 * 1000
const TRANSIENT_PAUSE_MS = 10 * 60 * 1000
// The usage card waits for its asks: an endpoint that holds an unknown path open costs it 5 s, not 15.
const ENDPOINT_TIMEOUT_MS = 5_000

const CREDENTIALS_VALUE = Object.freeze({ label: '额度', value: '凭据失效' })
// The same words for a conversation whose language is English (io.lang = 'en';
// the group's /hud). The console and every other caller keep the Chinese ones.
const CREDENTIALS_VALUE_EN = Object.freeze({ label: 'credentials', value: 'no longer valid' })
const LABELS = Object.freeze({ zh: Object.freeze({ quota: '额度', balance: '余额', subscription: '订阅额度', credits: '点数', key: '本 Key' }),
  en: Object.freeze({ quota: 'usage', balance: 'balance', subscription: 'subscription usage', credits: 'credits', key: 'this key' }) })
const labelsFor = lang => (lang === 'en' ? LABELS.en : LABELS.zh)

// One request → { status, body }. Network error / timeout ⇒ status null (the core
// files it under `transient`). Non-JSON bodies travel as text so the core can still
// say `malformed`. The body is handed to the core and dropped — never logged.
async function request(url, headers, { fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS, redirect } = {}) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const r = await fetchImpl(url, { headers, signal: ac.signal, ...(redirect ? { redirect } : {}) })
    const text = await r.text()
    let body = text
    try { body = JSON.parse(text) } catch { /* 非 JSON:原文交给核心判 malformed */ }
    return { status: r.status, body }
  } catch { return { status: null, body: null } } finally { clearTimeout(timer) }
}

// baseUrl → 哪一家的余额接口(null = 这家根本没有公开余额接口,如火山 coding plan)。按端点的主机名查
// 模型来源清单(src/providers.js 各地区的 quota),不再按字符串猜。
// 抽出来是为了「能不能查」与「怎么查」共用同一份判定 —— 两处各写一份必然漂移,而漂移的
// 后果正是群里那句错话:明明这家没接口,却说成「暂时没查到,稍后再试」让人白等。
const balanceKind = (base = '') => { const q = quotaFor(base); return q ? q.kind : null }
const quotaHost = (base) => quotaFor(base).host

// 核心的 windows[] → 与 Claude 订阅额度同一种一行:`5h:42% │ 7d:10% (5d)`。
// 复用 claudeusage.formatClaudeUsage,窗口名映射:session=5h · weekly=7d · weekly_scoped=模型名。
function formatWindows(windows, now = Date.now(), lang = 'zh') {
  const { formatClaudeUsage } = require('./agent/claudeusage')
  const limits = (Array.isArray(windows) ? windows : []).map((w) => ({
    kind: w.kind === 'weekly' ? 'weekly_all' : w.kind,
    percent: w.percentUsed,
    resetsAt: w.resetsAt,
    scopeName: w.scopeName || '',
  }))
  return formatClaudeUsage(limits, now, lang)
}

const CURRENCY_SIGN = { CNY: '¥', RMB: '¥', USD: '$' }
const trimNumber = n => (Math.round(n * 100) / 100).toString()
function formatBalance(balance) {
  if (!balance || typeof balance.amount !== 'number' || !Number.isFinite(balance.amount)) return null
  // Points, not money: no currency sign, no forced decimals.
  if (balance.currency === 'credits') return trimNumber(balance.amount)
  const sign = CURRENCY_SIGN[String(balance.currency || '').toUpperCase()]
  return sign ? `${sign}${balance.amount.toFixed(2)}` : `${balance.amount.toFixed(2)} ${balance.currency || ''}`.trim()
}

// 核心的成功结果 → 卡片一行;窗口优先(额度),否则余额;两者皆无 ⇒ null。
// Points (`credits`) ride beside the windows, and a per-key cap after them:
// `5h:20% │ 7d:8% · 点数 123.5 · 本 Key 12.5/50`. Other providers give one of the two.
function render(parsed, now, lang = 'zh') {
  const L = labelsFor(lang)
  const windows = formatWindows(parsed.windows, now, lang)
  const balance = formatBalance(parsed.balance)
  const points = parsed.balance && parsed.balance.currency === 'credits'
  const cap = parsed.keyQuota && Number.isFinite(parsed.keyQuota.used) && Number.isFinite(parsed.keyQuota.limit)
    ? `${L.key} ${trimNumber(parsed.keyQuota.used)}/${trimNumber(parsed.keyQuota.limit)}` : ''
  const parts = []
  if (windows) parts.push(windows)
  if (balance) parts.push(points ? `${L.credits} ${balance}` : (windows ? `${L.balance} ${balance}` : balance))
  if (cap) parts.push(cap)
  if (!parts.length) return null
  if (windows) return { label: L.quota, value: parts.join(' · ') }
  return { label: points ? L.quota : L.balance, value: parts.join(' · ') }
}

// 每家的取数顺序。返回核心的 usage_parse 结果(成功或失败),不在这里解释。
async function probeGlm(base, key, io) {
  const host = quotaHost(base)
  const now = io.now()
  // coding plan 配额(5 小时 / 周窗口)。鉴权头不带 Bearer(智谱监控接口的口径)。
  const quota = await request(`${host}/api/monitor/usage/quota/limit`,
    { Authorization: key, 'Accept-Language': 'en-US,en' }, io)
  const q = usageParse('glm', 'quota', quota.status, quota.body, now)
  if (q.ok || (q.error !== 'noplan' && q.error !== 'credentials' && q.error !== 'transient')) return q
  // 没有 coding plan ⇒ 按量付费账户,退回余额;配额接口拒绝/抖动时也问一次余额 —— 两个接口
  // 鉴权口径未必相同,只有**两边都**说凭据不对才显示「凭据失效」;任一边抖动按瞬时算(保上次好值)。
  const bal = await request(`${host}/api/biz/account/query-customer-account-report`, { Authorization: `Bearer ${key}` }, io)
  const b = usageParse('glm', 'balance', bal.status, bal.body, io.now())
  if (b.ok) return b
  if (q.error === 'credentials' && b.error === 'credentials') return q
  if (q.error === 'transient' || b.error === 'transient') return { ok: false, error: 'transient', detail: 'glm quota/balance transient' }
  return b.error === 'credentials' ? { ok: false, error: 'malformed', detail: 'glm balance credentials without quota agreement' } : b
}

async function probeMinimax(base, key, io) {
  // A card asks its own region's host: api.minimax.cn (current mainland docs), api.minimaxi.com (older docs, still
  // served) or api.minimax.io. Both mainland quota routes exist (11-20, no key: 200 with the same auth error body).
  const host = quotaHost(base)
  const headers = { Authorization: `Bearer ${key}` }
  const plan = await request(`${host}/v1/api/openplatform/coding_plan/remains`, headers, io)
  const p = usageParse('minimax', 'quota', plan.status, plan.body, io.now())
  if (p.ok || (p.error !== 'malformed' && p.error !== 'none')) return p
  // 旧接口(Token Plan):形状相同,只在新接口认不得时退回
  const legacy = await request(`${host}/v1/token_plan/remains`, headers, io)
  return usageParse('minimax', 'quota', legacy.status, legacy.body, io.now())
}

async function probeDeepseek(base, key, io) {
  const r = await request(`${quotaHost(base)}/user/balance`, { Authorization: `Bearer ${key}` }, io)
  return usageParse('deepseek', 'balance', r.status, r.body, io.now())
}

// A points account: one call, either header works; it costs no quota and is rate
// limited (the 5-minute cache stays well under the limit).
async function probePoints(base, key, io) {
  const r = await request(`${quotaHost(base)}/v1/account/balance`, { Authorization: `Bearer ${key}` }, io)
  return usageParse('points', 'balance', r.status, r.body, io.now())
}

// A custom endpoint: the host its turns go to, the card's key as a bearer token (the gateway takes either
// header). A redirect is not followed: the answer of another address is not this card's (a 3xx is `absent`).
async function probeEndpoint(base, key, answered, io) {
  const r = await request(`${String(base).replace(/\/+$/, '')}/api/oauth/usage`, { Authorization: `Bearer ${key}` },
    { ...io, timeoutMs: Math.min(io.timeoutMs || REQUEST_TIMEOUT_MS, ENDPOINT_TIMEOUT_MS), redirect: 'manual' })
  return usageParse('claude', 'endpoint', r.status, r.body, io.now(), { answered })
}

const PROBES = { glm: probeGlm, minimax: probeMinimax, deepseek: probeDeepseek, points: probePoints }

const keyHash = (key) => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16)

// A third-party card whose endpoint (the one its turns go to) is in no entry of src/providers.js, written
// as an http(s) address with a host, and is not the official Anthropic endpoint.
const isCustomEndpoint = (p) => {
  if (!p || p.runner === 'codex' || !p.baseUrl) return false
  const url = cardEndpoint(p), host = hostOf(url)
  return /^https?:\/\//i.test(url) && !!host && !NO_USAGE_HOSTS.has(host) && !forBase(p.baseUrl) && !forBase(url)
}
const pauseKey = (p) => `${cardEndpoint(p)}|${keyHash(p.apiKey || '')}`
// The endpoint's last answer says it has no usage API, or it never answered; the pause has not run out.
const knownNone = (p, now = Date.now()) => {
  const x = ENDPOINT_PAUSE.get(pauseKey(p))
  return !!x && now < x.until && !x.parsed.ok && (x.parsed.error === 'absent' || x.parsed.error === 'unanswered')
}
// One ask of a custom endpoint, or the answer it gave within the pause.
async function askEndpoint(p, key, io) {
  const pk = pauseKey(p), paused = ENDPOINT_PAUSE.get(pk)
  if (paused && io.now() < paused.until) return paused.parsed
  const parsed = await probeEndpoint(cardEndpoint(p), key, ENDPOINT_SEEN.has(pk), io)
  if (parsed.ok) { ENDPOINT_SEEN.add(pk); ENDPOINT_PAUSE.delete(pk); return parsed }
  if (parsed.error === 'absent') ENDPOINT_SEEN.delete(pk)
  ENDPOINT_PAUSE.set(pk, { until: io.now() + (parsed.error === 'absent' ? ABSENT_PAUSE_MS : TRANSIENT_PAUSE_MS), parsed })
  return parsed
}

// 单个 provider → { label, value } | null。`io`:bin(cfg.agent.bin,登录态 claude 的兜底要用)
// 与可测注入(fetchImpl / now / timeoutMs)。io.lang = 'en':英文会话的 /hud,标签与窗口名用英文。
async function providerUsage(provider, io = {}) { return (await providerUsageDetail(provider, io)).val }

// The same line (`val`) and the facts behind it (`usage`, as the overview's
// usage card reads them): `{ source: 'parse', result }` with the core's
// usage_parse answer (the remembered good one after a transient failure),
// `{ source: 'claude', limits }` for a Claude subscription, `{ source:
// 'unsupported' }` where nothing can be asked.
async function providerUsageDetail(provider, io = {}) {
  const key = provider.apiKey
  const base = provider.baseUrl || ''
  const lang = io.lang === 'en' ? 'en' : 'zh'
  // Claude 订阅登录形态(无 baseUrl、非 codex):额度走 oauth/usage(cc-hud 同源通道,
  // v0.11.3;凭据取本机 Claude Code 登录态,拿不到/未登录 ⇒ 走 claudeusage 的兜底,仍可能 null)。
  if (!base && provider.runner !== 'codex') {
    const claude = require('./agent/claudeusage')
    const v = await claude.usageLine({ ...(io.bin ? { bin: io.bin } : {}), ...(lang === 'en' ? { lang } : {}) })
    return { val: v ? { label: labelsFor(lang).subscription, value: v } : null, usage: { source: 'claude', limits: claude.lastLimits() } }
  }
  const unsupported = { val: null, usage: { source: 'unsupported' } }
  if (!key) return unsupported

  const custom = isCustomEndpoint(provider)
  const kind = custom ? 'endpoint' : balanceKind(base)
  const probe = custom ? (_base, k, io2) => askEndpoint(provider, k, io2) : PROBES[kind]
  if (!probe) return unsupported // a listed endpoint without a usage route (Kimi), the official endpoint
  const now = typeof io.now === 'function' ? io.now : Date.now
  const ctx = { fetchImpl: io.fetchImpl || globalThis.fetch, timeoutMs: io.timeoutMs || REQUEST_TIMEOUT_MS, now }
  // The last good line is kept per language: its words differ.
  const where = custom ? cardEndpoint(provider) : base
  const goodKey = `${kind}|${where}|${keyHash(key)}` + (lang === 'en' ? '|en' : '')

  const parsed = await probe(base, key, ctx)
  if (!parsed.ok && (parsed.error === 'absent' || parsed.error === 'unanswered')) {
    // No usage now: the line it gave before goes too, in both languages.
    const plain = `${kind}|${where}|${keyHash(key)}`; LAST_GOOD.delete(plain); LAST_GOOD.delete(plain + '|en')
    return unsupported
  }
  const facts = result => ({ source: 'parse', result })
  if (parsed.ok) {
    const v = render(parsed, now(), lang)
    if (v) LAST_GOOD.set(goodKey, { val: v, result: parsed, ts: now() })
    return { val: v, usage: facts(parsed) }
  }
  // Credentials that no longer work void the remembered line in every language.
  if (parsed.error === 'credentials') { const plain = `${kind}|${base}|${keyHash(key)}`; LAST_GOOD.delete(plain); LAST_GOOD.delete(plain + '|en'); return { val: { ...(lang === 'en' ? CREDENTIALS_VALUE_EN : CREDENTIALS_VALUE) }, usage: facts(parsed) } }
  if (parsed.error === 'transient') {
    const last = LAST_GOOD.get(goodKey)
    if (last && now() - last.ts < LAST_GOOD_TTL_MS) return { val: last.val, usage: facts(last.result) }
    LAST_GOOD.delete(goodKey)
  }
  return { val: null, usage: facts(parsed) } // malformed / none / stale transient
}

// Facts that came with a line replace the card's previous ones; facts without
// a line replace them only when the card has none for this endpoint and key
// (the line falls back the same way: the last one shown stays).
// A signed-in Claude card's numbers belong to the account signed in when they
// were read: a sign-in starts a new generation (claudeusage.newSignIn), and
// what was read before it is neither shown nor kept.
const loginGen = (p) => {
  if (!isClaudeLogin(p)) return 0
  try { return require('./agent/claudeusage').signInGeneration() } catch { return 0 }
}
// Both endpoints a card names: the one a listed provider is asked by (baseUrl) and the one its turns go to
// (its env first). Another one in either is another account.
const cardPlaces = (p) => `${(p && p.baseUrl) || ''}|${cardEndpoint(p)}`
const factPrint = (p) => `${cardPlaces(p)}|${keyHash((p && p.apiKey) || '')}|${loginGen(p)}`
function rememberFacts(name, provider, detail, ts, gen = loginGen(provider)) {
  if (!detail || !detail.usage || gen !== loginGen(provider)) return
  const print = factPrint(provider)
  const prev = FACTS.get(name)
  // A card that has no usage now (a custom endpoint that said so) drops the facts it had.
  if (detail.val || !prev || prev.print !== print || detail.usage.source === 'unsupported') FACTS.set(name, { print, usage: detail.usage, ts })
}

// 能不能给这个 provider 查额度 —— getUsage 与 refreshUsage 共用的单一判据(两处各写一份
// 必然漂移:手点刷新放行了 hidden,就等于绕开「hidden ⇒ 零探测」)。
//   hidden = operator 主动撤下 ⇒ 不拉(卡片都不显示,拉了白拉;生产机的 claude 标 hidden,
//   不该为它去翻 Keychain)· codex 额度走自家 app-server 通道(codexstatus),不在这 ·
//   第三方缺 key 查不了。剩下 = 第三方有 key / 登录态 claude(无 baseUrl 非 codex),都可查。
const queryable = (p) => !!p && !p.hidden && p.runner !== 'codex' && !(p.baseUrl && !p.apiKey)

// 登录态 claude(无 baseUrl、非 codex)—— 它的额度走 claudeusage 那条通道,自带 60s TTL。
const isClaudeLogin = (p) => !!p && !p.baseUrl && p.runner !== 'codex'

// 这个模型形态**本来**有没有额度可查(与 providerUsage 的分支一一对应)。
// queryable 答的是「该不该去探」(撤下的、缺 key 的、走自家通道的都别探);这里答的是
// 「探了本该有没有数」—— 两者不是一回事:火山这类第三方 key 齐全该探,但它没有公开余额接口,
// 查不到是**结构性**的,不是网络抖动。分不开这两件事,群里就只能把偶发失败也说成「不支持」。
//
// ⚠ **不看 hidden**(2026-08-11 修回归):hidden 只是「控制台的模型页别列它」这一条收纳口径,
// 群照样在用它 —— 生产机的 claude 正是 hidden。把 queryable 的 !hidden 混进来,群里 /hud 就会
// 对着一个天天在跑的模型说「不支持查额度」,而它明明查得到。缺 key 仍算「不支持」(旧行为)。
// A custom endpoint may have one (a gateway answering the Claude usage shape) until it says it has none
// or does not answer the first time. `now` for tests.
const hasUsageApi = (p, now = Date.now()) => !!p && p.runner !== 'codex' && !(p.baseUrl && !p.apiKey)
  && (isClaudeLogin(p) || !!balanceKind(p.baseUrl || '') || (isCustomEndpoint(p) && !knownNone(p, now)))

// Fetch balances for all keyed providers (resolved apiKey). Returns { name: {label,value} }.
// `lang: 'en'`: the console in English; its lines are worded and cached apart.
const cacheKey = (name, lang) => (lang === 'en' ? `${name}|en` : name)
async function getUsage(providers = {}, { bin, lang = 'zh' } = {}) {
  const out = {}
  await Promise.all(Object.entries(providers).map(async ([name, p]) => {
    if (!queryable(p)) return
    const ck = cacheKey(name, lang), gen = loginGen(p), print = factPrint(p)
    // Only for the endpoint, key and sign-in it was read with: a card removed
    // and added again under the same name, or given another key, asks again.
    const c = CACHE.get(ck)?.print === print ? CACHE.get(ck) : null
    if (c && Date.now() - c.ts < TTL) { out[name] = c.val; return }
    const detail = await providerUsageDetail(p, { ...(bin ? { bin } : {}), ...(lang === 'en' ? { lang } : {}) })
    const v = detail.val
    // Signed in again while this was asking: the answer is shown but not kept.
    if (gen !== loginGen(p)) { if (v) out[name] = v; return }
    rememberFacts(name, p, detail, Date.now(), gen)
    if (v) { CACHE.set(ck, { val: v, ts: Date.now(), gen, print }); out[name] = v }
    // A card that has no usage now shows no old line either (a custom endpoint that said so).
    else if (detail.usage && detail.usage.source === 'unsupported') { CACHE.delete(name); CACHE.delete(`${name}|en`) }
    else if (c) out[name] = c.val // stale fallback
  }))
  return out
}

// 单个 provider 强制刷新(控制台额度行的「↻」)。**点按钮 = 要此刻的数**,所以两层缓存都得绕:
// 本模块的 5 分钟 CACHE,以及登录态 claude 那条通道自己的 60s TTL(与 /api/claude/verify 同口径)。
// ⚠ 拉不到时把上一次的值留在缓存里 —— 手点刷新失败不该让卡片上原本显示着的额度行凭空消失
// (旧 ts 保留 ⇒ 它照样算过期,下一次 getUsage 仍会重拉)。probe/now 注入是为了可单测。
async function refreshUsage(name, provider, { probe = null, now = Date.now, bin, lang = 'zh' } = {}) {
  const ck = cacheKey(name, lang)
  if (!queryable(provider)) { CACHE.delete(name); CACHE.delete(`${name}|en`); return null }
  const gen = loginGen(provider), print = factPrint(provider)
  const prev = CACHE.get(ck)?.print === print ? CACHE.get(ck) : null
  CACHE.delete(ck)
  if (isCustomEndpoint(provider)) ENDPOINT_PAUSE.delete(pauseKey(provider)) // a press asks the endpoint again
  if (isClaudeLogin(provider)) { try { require('./agent/claudeusage').clearCache() } catch { /* best-effort */ } }
  let gone = false // the card has no usage now: no old line comes back
  const ask = probe || (async (p, io) => {
    const detail = await providerUsageDetail(p, io)
    gone = !!detail.usage && detail.usage.source === 'unsupported'
    rememberFacts(name, p, detail, now(), gen)
    return detail.val
  })
  const v = await ask(provider, { ...(bin ? { bin } : {}), ...(lang === 'en' ? { lang } : {}) }).catch(() => null)
  if (gen !== loginGen(provider)) return v
  if (v) CACHE.set(ck, { val: v, ts: now(), gen, print })
  else if (gone) { CACHE.delete(name); CACHE.delete(`${name}|en`) }
  else if (prev) CACHE.set(ck, prev)
  return v
}

// /hud 的额度探针(daemon 注入给 engine —— core 不认具体 runner)。放这儿而不是内联在
// 启动流程里,是为了它能被单测钉住:这层的两个判断都出过事。
//
// 返回 **{ supported, value }**,两件事分开答:
//   supported = 这个模型形态本来能不能查(codex 走自家订阅通道 · 登录态 claude 与有余额接口的
//               第三方走 providerUsage);value = 此刻真查到的串,查不到给 null。
//   ⚠ 合成一个 null 就是本案的根因:群里于是把「接口超时/限流」一律说成「模型不支持查额度」,
//     而这两句话给群成员的下一步完全相反(一个别再问,一个过会儿再问)。
// 缓存:**成功压 60s,失败只压 10s**(与 claudeusage 同口径)—— 失败也压一分钟,等于一次
// 偶发超时让整整一分钟查不到;完全不压又让连点 /hud 直捅端点限流。
// `bin` = cfg.agent.bin:登录态 claude 的额度兜底要起它(见 claudeusage),不传就是 PATH 上的 claude。
function createUsageProbe({ codexUsage = async () => null, probe = providerUsage, ttl = 60_000, failTtl = 10_000, now = Date.now, bin } = {}) {
  const cache = new Map() // provider name + '|' + both endpoints + key + language + sign-in -> { v, ts }
  // The third argument is given by an English conversation only ({ lang: 'en' }):
  // its line is worded and cached apart from the Chinese one.
  return async (name, provider, { lang = 'zh' } = {}) => {
    const en = lang === 'en'
    const isCodex = !!provider && provider.runner === 'codex'
    if (!isCodex && !hasUsageApi(provider)) return { supported: false, value: null }
    // 缓存键带上端点(baseUrl 与任务实际走的 env 端点):控制台热改端点(deepseek → minimax)后名字没变,只按名字缓存会让
    // 接下来 60 秒把上一家的余额当成这一家的报出去 —— 换了端点就是换了账,不许串味。
    // Key 也算:同名卡删了再加、或换了 Key,也是换了账。
    // A signed-in Claude card: the sign-in generation too (a new account, new numbers).
    const gen = isCodex ? 0 : loginGen(provider)
    const key = name + '|' + cardPlaces(provider) + '|' + keyHash((provider && provider.apiKey) || '') + (en ? '|en' : '') + '|' + gen
    const c = cache.get(key)
    if (c && now() - c.ts < (c.v ? ttl : failTtl)) return { supported: true, value: c.v }
    let v = null
    try {
      if (isCodex) v = await (en ? codexUsage(provider, { lang }) : codexUsage(provider))
      else { const u = await probe(provider, { ...(bin ? { bin } : {}), ...(en ? { lang } : {}) }); v = u ? `${u.label} ${u.value}` : null }
    } catch { v = null }
    if (gen === (isCodex ? 0 : loginGen(provider))) cache.set(key, { v: v || null, ts: now() })
    // A custom endpoint that has just said it has no usage API: not supported, not "not found yet".
    return { supported: isCodex || hasUsageApi(provider), value: v || null }
  }
}

// The usage facts of one model card for the overview's usage card and when
// they were fetched: `{ source: 'unsupported' }` where the card has nothing to
// ask, `{ source: 'pending' }` before anything was fetched for its endpoint and
// key (at: null). Codex subscriptions are read from their own probe.
function usageFacts(name, provider) {
  if (!hasUsageApi(provider)) return { usage: { source: 'unsupported' }, at: null }
  const f = FACTS.get(name)
  if (f && f.print === factPrint(provider)) return { usage: f.usage, at: f.ts }
  return { usage: { source: 'pending' }, at: null }
}

module.exports = { getUsage, providerUsage, providerUsageDetail, refreshUsage, usageFacts, queryable, hasUsageApi, createUsageProbe, REQUEST_TIMEOUT_MS, LAST_GOOD_TTL_MS }
