'use strict'
// 「这张模型卡能选什么」(;两家都改成实时清单)。bin 注入给 engine.modelCatalog,控制台同一份;core 只认返回形状:
//   { ok, models: [{ id, name?, efforts?, defEffort? }] | null, aliases: [], aliasOf?: { 别名: 具体型号 }, efforts: [],
//     recommended: { model, effort }, source: 'live' | 'saved' | 'builtin' }
//   models === null ⇒ 这家没有可选清单(第三方端点):群里只能调深度,型号到后台改 —— 打错一个字下一轮就报错,
//   比让人在群里瞎试更稳。ok === false ⇒ 有清单但这会儿取不到(codex 探测失败、也没存过):型号这一项整条拒绝,不猜。
//
// 清单与名称一律取两家 CLI 的**实时数据**:
//   Codex = app-server model/list(官方显示名 GPT-6.1-Sol、★ 默认型号、各型号支持与默认的深度);
//   Claude 订阅 = Claude Code 初始化握手报的 /model 选单(claudemodels.probeModels:官方显示名、各型号支持的深度、
//     default 指向的推荐型号;别名 opus / sonnet … 打进来存成它此刻指向的具体型号)。
//   都是 10 分钟缓存、过期先给旧的后台再刷(模型卡按钮回调要 3 秒内回包,现场探测要好几秒);每次拿到就存盘(cacheFile),
//   重启后 / 探测失败时先用存盘的(source 'saved')—— 不再退回写死在代码里、早已过时的候选。Claude 从没拿到过才用内置候选。
//   拿到的显示名登记进 core/modelname.js(群里回执、卡片、控制台都按官方名称显示)。
// recommended(没有「模型卡默认」):新绑的群、换到没选过的后端、模型卡「测试」预填 / 兜底用的推荐项 ——
//   Codex = ★ 型号 + 它自带的默认深度;Claude 订阅 = 握手里 default 指向的型号 + xhigh(Claude Code 自己的默认档);
//   第三方 = 型号由模型卡定(空)+ xhigh。只用于预填与迁移,运行时不拿它悄悄兜底。
// Key-route providers (src/providers.js: DeepSeek, GLM, Kimi, MiniMax …) are chosen per group like the two
// subscriptions: the documented main models of the registry entry, replaced by the provider's own live list once the
// card has a key and the probe answers (10-minute cache like the others; a missing or failed probe never blocks a
// card click, and the typed /model waits at most FRESH_WAIT_MS). recommended = the registry's main model and depth.
// A custom endpoint (no registry entry) with a key gets its own live list the same way (same cache), cut by the core to
// the models a conversation can be set to (endpoint_step `models`, ABI 64: no image, video, speech or embedding models;
// ABI 66: no alias the endpoint names after a model it also lists; ABI 67: the most capable first);
// recommended.model stays '' so a group that has not picked one runs on the card's model. A custom endpoint that lists
// nothing (no key, no answer, nothing left) keeps models:null: its model stays on the model card.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const providers = require('./providers')
const { recommendEffort } = require('./core/modelcmd') // 推荐深度的口径只此一份(engine 的 /model 与模型卡同用)
const { setModelNames } = require('./core/modelname')
const { endpointStep } = require('./agent/privatecore')
const { cardEndpoint, cardKey } = require('./endpointroute') // the endpoint a card's turns go to and the key they carry (its env first)

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] // Claude Code 的五档(code.claude.com model-config)
// Codex 服务端真正接受的档(与控制台 RE_LEGAL 同一份口径):model/list 会过报(把 ultra 列进去),先过一道
const CODEX_LEGAL = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const CLAUDE_ALIASES = ['opus', 'sonnet', 'haiku'] // 只在拿不到实时清单、退回内置候选时用(原样交给 CLI)
const CLAUDE_EFFORT = 'xhigh'
const TTL = 600_000
const EMPTY_TTL = 30_000 // a card with no list yet: a miss at the start is not kept for ten minutes
const EMPTY_TRIES = 6 // misses in a row before it waits the full TTL too (a wrong key, an endpoint without a list)
// How long the chat /model entry waits for a stale list to refresh; past it the
// old list is used and the refresh finishes in the background.
const FRESH_WAIT_MS = 8000
// A custom endpoint has no documented list to answer with while its first probe runs: that first ask waits this
// long for it (under the 3 s a card click must answer in), so the console does not keep "no list" for the session.
const CUSTOM_FIRST_WAIT_MS = 2000

// A card whose model each group picks from a list: a registry provider (by its endpoint, never its name).
const isKeyRoute = (p = {}) => !!providers.forCard(p)
// The documented names show on group cards and receipts before any live list is fetched.
setModelNames(providers.PROVIDERS.flatMap((e) => providers.choicesOf(e).map((m) => ({ id: m.id, name: m.label }))))
const asModel = (m) => ({ id: m.id, ...(m.label && m.label !== m.id ? { name: m.label } : {}),
  ...(Array.isArray(m.efforts) ? { efforts: m.efforts.slice() } : {}),
  ...(Number.isSafeInteger(m.context) ? { context: m.context } : {}), ...(typeof m.vision === 'boolean' ? { vision: m.vision } : {}),
  ...(m.family ? { family: m.family } : {}) })
function keyRouteCatalog(entry, models, source) {
  return { ok: true, models: models.map(asModel), aliases: [], efforts: CLAUDE_EFFORTS.slice(),
    recommended: { model: entry.model, effort: entry.effort || CLAUDE_EFFORT }, source }
}
// The registry's own list for a key-route card (no network), or null for any other card.
function staticCatalog(p) {
  const hit = providers.forCard(p)
  return hit ? keyRouteCatalog(hit.entry, providers.choicesOf(hit.entry), 'builtin') : null
}
const keyHash = (key) => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16)

// fetchImpl: the live model lists of key-route cards are probed only when it is given (the service passes
// globalThis.fetch; tests and embeddings pass nothing and get the documented lists).
function createModelCatalog({ codexstatus, claudemodels, claudeBin = 'claude', cacheFile = null, now = () => Date.now(), log = () => {}, fetchImpl = null } = {}) {
  const live = { codex: null, claude: null } // { at, data }
  const inflight = { codex: null, claude: null }
  const fetchers = {
    codex: async () => { const l = await codexstatus.listModels('codex'); return Array.isArray(l) && l.length ? l : null },
    claude: async () => (claudemodels && typeof claudemodels.probeModels === 'function' ? claudemodels.probeModels(claudeBin) : null),
  }
  const register = (kind, data) => {
    try {
      if (kind === 'codex') setModelNames(data.map((m) => ({ id: m.model, name: m.name })))
      else setModelNames(data.models)
    } catch { /* 名称登记失败只影响显示 */ }
  }
  // 存盘的上次结果:at 记 0 ⇒ 第一次用到就后台再刷一次
  if (cacheFile) {
    try {
      const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      for (const k of ['codex', 'claude']) if (saved && saved[k] && saved[k].data) { live[k] = { at: 0, data: saved[k].data, saved: true }; register(k, saved[k].data) }
    } catch { /* 没有 / 坏了就当没有 */ }
  }
  const persist = () => {
    if (!cacheFile) return
    try {
      const out = {}
      for (const k of ['codex', 'claude']) if (live[k]) out[k] = { at: live[k].at || now(), data: live[k].data }
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
      const tmp = cacheFile + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(out))
      fs.renameSync(tmp, cacheFile)
    } catch (e) { log('可选型号存盘失败: ' + (e && e.message)) }
  }
  const refresh = (kind) => {
    if (!inflight[kind]) {
      inflight[kind] = Promise.resolve().then(() => fetchers[kind]()).catch(() => null)
        .then((data) => {
          if (data) { live[kind] = { at: now(), data }; register(kind, data); persist() }
          else log(`${kind === 'codex' ? 'codex' : 'Claude'} 可选型号探测失败 —— 沿用上次结果(如有)`)
        })
        .finally(() => { inflight[kind] = null })
    }
    return inflight[kind]
  }
  // 有结果就先用、过期了后台再刷;从没取到过(也没存盘)才等这一次。
  // waitMs (the chat /model entry): a stale list waits for its refresh, at most
  // waitMs; a late or failed probe still answers with the old list. Card clicks
  // pass nothing (their callback must answer within seconds).
  async function get(kind, waitMs = 0) {
    const c = live[kind]
    if (c) {
      if (now() - c.at >= TTL) {
        const job = refresh(kind)
        if (waitMs > 0) {
          let timer
          await Promise.race([job, new Promise((r) => { timer = setTimeout(r, waitMs) })])
          clearTimeout(timer)
          return live[kind].data
        }
      }
      return c.data
    }
    await refresh(kind)
    return live[kind] ? live[kind].data : null
  }
  const sourceOf = (kind) => (live[kind] && live[kind].saved && !live[kind].at ? 'saved' : 'live')

  // Live lists of key-route and custom endpoint cards, per card endpoint and key (hashed): { at, ids | null, names }. A failed probe keeps the previous
  // ids and is not retried before the TTL (one with no list yet, before EMPTY_TTL, EMPTY_TRIES times); nothing about the key or the answer is logged.
  // krDeadline: when the first plain ask of a probe stops waiting. Every plain ask behind it waits until then at
  // most, so a hanging endpoint costs one wait however many asks come (a card confirm asks two or three times, the
  // console warms one in the background), and an ask that comes a little later still gets the list in time.
  const krLive = new Map(), krInflight = new Map(), krDeadline = new Map()
  const krStale = (c) => !c || now() - c.at >= (c.ids || c.misses >= EMPTY_TRIES ? TTL : EMPTY_TTL)
  async function keyRouteIds(name, p, waitMs, firstWaitMs = 0, custom = false) {
    const key = custom ? cardKey(p) : typeof p.apiKey === 'string' && !p.apiKey.startsWith('env:') ? p.apiKey : ''
    // A custom card's list comes from where its turns go, and a redirect is no list; a preset's from its own address.
    const base = custom ? cardEndpoint(p) : p.baseUrl
    if (!fetchImpl || !key || !base) return null
    const k = `${name}|${base}|${keyHash(key)}`
    const c = krLive.get(k)
    if (krStale(c) && !krInflight.has(k)) {
      krInflight.set(k, providers.probeModels({ baseUrl: base, apiKey: key, fetchImpl, ...(custom ? { redirect: 'manual' } : {}) }).catch(() => ({ ok: false }))
        .then((r) => { krLive.set(k, { at: now(), misses: r.ok ? 0 : ((c && c.misses) || 0) + 1, ids: r.ok ? r.ids : (c && c.ids) || null, names: r.ok ? r.names || {} : (c && c.names) || {} }); if (!r.ok) log(`${name} 可选型号探测失败 —— ${c && c.ids ? '用上次的清单' : custom ? '这个端点暂时没有清单' : '用文档里的清单'}`) })
        .finally(() => { krInflight.delete(k); krDeadline.delete(k) }))
    }
    if (krInflight.has(k) && (waitMs > 0 || !c)) {
      let wait = waitMs
      if (wait <= 0 && !c && firstWaitMs > 0) {
        if (!krDeadline.has(k)) krDeadline.set(k, Date.now() + firstWaitMs)
        wait = krDeadline.get(k) - Date.now()
      }
      let timer // a wait of 0 still yields once, as a probe answered in the same turn is taken
      await Promise.race([krInflight.get(k), new Promise((r) => { timer = setTimeout(r, Math.max(0, wait)) })])
      clearTimeout(timer)
    }
    const cur = krLive.get(k)
    return cur && cur.ids && cur.ids.length ? cur : null
  }

  // The core's cut of a custom endpoint's list; a core that cannot answer means no list (logged once).
  let coreRefusedLogged = false
  // { models, aliasOf }: aliasOf maps each alias the core left out to the listed model it stands for (ABI 66), so a
  // group that types the alias in /model gets that model (modelcmd.resolveModel reads cat.aliasOf).
  function chatModels(ids, names) {
    try { const r = endpointStep({ type: 'models', ids, names: names || null }); return { models: r.models, aliasOf: r.aliasOf || {} } } catch (e) {
      if (!coreRefusedLogged) { coreRefusedLogged = true; log('自定义端点的型号清单没过核心 —— 按没有清单处理: ' + (e && e.message)) }
      return { models: [], aliasOf: {} }
    }
  }

  // opts.fresh: wait for a stale list to refresh first (opts.waitMs, default 8 s); see get.
  async function catalog(name, provider, opts) {
    const p = provider || {}
    const waitMs = opts && opts.fresh ? (Number(opts.waitMs) > 0 ? Number(opts.waitMs) : FRESH_WAIT_MS) : 0
    if (p.runner === 'codex') {
      const list = await get('codex', waitMs)
      if (!list) return { ok: false, models: [], aliases: [], efforts: CODEX_LEGAL.slice(1), recommended: { model: '', effort: '' } }
      const models = list.map((m) => ({
        id: m.model,
        ...(m.name ? { name: m.name } : {}),
        efforts: (m.efforts || []).filter((e) => CODEX_LEGAL.includes(e)),
        ...(m.defEffort && CODEX_LEGAL.includes(m.defEffort) ? { defEffort: m.defEffort } : {}),
        ...(Array.isArray(m.speeds) && m.speeds.length ? { speeds: m.speeds.slice() } : {}), // 这型号能开 Fast(core/modelcmd.js speedsFor)
      }))
      const star = list.find((m) => m.isDefault) || list[0]
      const cat = { ok: true, models, aliases: [], efforts: CODEX_LEGAL.slice(1), source: sourceOf('codex') }
      cat.recommended = { model: star.model, effort: '' }
      cat.recommended.effort = recommendEffort(cat, star.model)
      return cat
    }
    const kr = providers.forCard(p)
    if (kr) {
      const got = await keyRouteIds(name, p, waitMs)
      return got ? keyRouteCatalog(kr.entry, providers.mergeLive(kr.entry, got.ids, got.names), 'live') : staticCatalog(p)
    }
    if (!p.baseUrl) {
      const d = await get('claude', waitMs)
      if (d && Array.isArray(d.models) && d.models.length) {
        const models = d.models.map((m) => ({ id: m.id, name: m.name, ...(m.effort !== false && m.efforts && m.efforts.length ? { efforts: m.efforts.slice() } : {}) }))
        const cat = { ok: true, models, aliases: [], aliasOf: { ...(d.aliasOf || {}) }, efforts: CLAUDE_EFFORTS.slice(), source: sourceOf('claude') }
        cat.recommended = { model: d.recommended || models[0].id, effort: CLAUDE_EFFORT }
        cat.recommended.effort = recommendEffort(cat, cat.recommended.model) // xhigh 不在这型号的档里才换
        return cat
      }
      // 从没拿到过实时清单(没登录 / CLI 太老 / 超时)⇒ 内置候选 + 本机账号额外项 + 官方别名
      let ids = []
      try { ids = claudemodels.mergeModels(claudemodels.readExtraModels()).map((m) => m.id).filter(Boolean) } catch { ids = claudemodels.BUILTIN.map((m) => m.id).filter(Boolean) }
      return { ok: true, models: ids.map((id) => ({ id })), aliases: CLAUDE_ALIASES.slice(), efforts: CLAUDE_EFFORTS.slice(), recommended: { model: ids[0] || '', effort: CLAUDE_EFFORT }, source: 'builtin' }
    }
    const got = await keyRouteIds(name, p, waitMs, CUSTOM_FIRST_WAIT_MS, true)
    const cut = got ? chatModels(got.ids, got.names) : { models: [], aliasOf: {} }
    const ids = cut.models
    if (ids.length) {
      const shown = providers.shortNames(got.names)
      const named = (id) => (typeof shown[id] === 'string' && shown[id] && shown[id] !== id ? { name: shown[id] } : {})
      return { ok: true, models: ids.map((id) => ({ id, ...named(id) })), aliases: [], aliasOf: { ...cut.aliasOf }, efforts: CLAUDE_EFFORTS.slice(),
        recommended: { model: '', effort: CLAUDE_EFFORT }, source: 'live' }
    }
    return { ok: true, models: null, aliases: [], efforts: CLAUDE_EFFORTS.slice(), recommended: { model: '', effort: CLAUDE_EFFORT } }
  }
  // Where the list of a card is asked for and kept, or null for a card that has none to ask for.
  const listOf = (name, p) => {
    if (!p || p.runner === 'codex') return null
    const base = cardEndpoint(p), preset = !!providers.forCard(p) && base === p.baseUrl
    const key = preset && typeof p.apiKey === 'string' && !p.apiKey.startsWith('env:') ? p.apiKey : cardKey(p)
    return fetchImpl && base && key ? { base, preset, k: `${name}|${base}|${keyHash(key)}` } : null
  }
  // The image model a card's endpoint offers (core endpoint_step `images`, ABI 70), read from the list this catalog
  // keeps for the card: a turn never waits for it. A list not fetched yet, or past the cache time, is fetched in the
  // background so the next turn knows. Asked where the card's turns go, since their key goes there with the picture's
  // request; a preset card moved by its own variables is asked as a custom one is. { model, endpoint } or null (a subscription, no key, no list or no image model in it).
  catalog.imageModel = (name, provider) => {
    const p = provider || {}, at = listOf(name, p)
    if (!at) return null
    const { base, preset } = at, c = krLive.get(at.k)
    if (krStale(c)) void keyRouteIds(name, p, 0, 0, !preset).catch(() => {})
    if (!c || !c.ids || !c.ids.length) return null
    let model = ''
    try { model = endpointStep({ type: 'images', ids: c.ids }).images[0] || '' } catch { return null }
    return model ? { model, endpoint: base } : null
  }
  // At a start: each card's list is asked for at once, so the first turn knows whether its card can make pictures; one
  // that did not come is asked for again every EMPTY_TTL until it has missed EMPTY_TRIES times (a slow line, a proxy
  // still starting). `cards` answers the cards as they are now: one removed, hidden, or given another address or key
  // meanwhile is not asked for with what it had. `later` is the clock, for tests.
  catalog.warmCards = (cards, { later = (run, ms) => { setTimeout(run, ms).unref?.() } } = {}) => {
    const where = (name) => { const p = (cards() || {})[name], at = p && !p.hidden ? listOf(name, p) : null; return at && { ...at, p } }
    const ask = async (name, k, left) => {
      const at = where(name)
      if (!at || (k && at.k !== k)) return
      try { await keyRouteIds(name, at.p, 0, 0, !at.preset); await krInflight.get(at.k) } catch {} // to its end, so the next one is due
      if (left > 1 && !krLive.get(at.k)?.ids) later(() => ask(name, at.k, left - 1), EMPTY_TTL + 500)
    }
    return Promise.all(Object.keys(cards() || {}).map((name) => ask(name, '', EMPTY_TRIES)))
  }
  // 守护进程启动时预热(有哪家的卡才探哪家):第一张模型卡 / 第一次打开群卡就不用等探测
  catalog.warm = (kinds = ['codex']) => Promise.all(kinds.filter((k) => fetchers[k]).map((k) => refresh(k)))
  // 原始清单(控制台 /api/codex/models · /api/claude/models 用:要 isDefault / 说明这些字段)+ 它是不是实时的
  catalog.raw = async (kind) => ({ data: fetchers[kind] ? await get(kind) : null, source: live[kind] ? sourceOf(kind) : 'none' })
  // Probe again now (console model card, after a confirmed sign-in): a model the
  // CLI just gained shows up without waiting for the cache to expire. Reports
  // whether this probe got a list and what it added or dropped against the
  // previous one. A failed probe is ok:false and keeps the previous list; with
  // no previous list it is first:true, never reported as "added".
  const brief = (kind, data) => (kind === 'codex' ? (data || []).map((m) => ({ id: m.model, name: m.name || m.model }))
    : ((data && data.models) || []).filter((m) => m && m.id).map((m) => ({ id: m.id, name: m.name || m.id })))
  catalog.refresh = async (kind) => {
    if (!Object.hasOwn(fetchers, kind)) return { ok: false, count: 0, added: [], removed: [], first: false }
    // A probe already running started before this request: let it finish, then probe again.
    if (inflight[kind]) await inflight[kind]
    const had = live[kind]
    const before = had ? brief(kind, had.data) : null
    await refresh(kind)
    const ok = !!live[kind] && live[kind] !== had // only a successful probe replaces the entry
    const after = live[kind] ? brief(kind, live[kind].data) : []
    const diff = (a, b) => a.filter((x) => !b.some((y) => y.id === x.id))
    return { ok, count: after.length, added: ok && before ? diff(after, before) : [], removed: ok && before ? diff(before, after) : [], first: ok && !before }
  }
  return catalog
}

module.exports = { isKeyRoute, staticCatalog, createModelCatalog, CLAUDE_EFFORTS, CODEX_LEGAL, CLAUDE_ALIASES }
