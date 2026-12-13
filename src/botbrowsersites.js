'use strict'
// The day's look at the sign-ins kept in the robot browser (macOS). A site
// ends a sign-in whenever it likes, and a task finds out at the sign-in page.
// So an address that opens only while signed in can be kept (`sintbot browser
// site add`, asked for by a conversation), and at most once a day each is opened in a
// background page and where it lands is read: where a signed-in browser
// landed when it was kept, or elsewhere. A sign-in that is gone is told once
// to the conversation that asked, and shown in the console.
//
// Which address is kept, when the look runs, what a landing says and what the
// console shows are the core's (browser_step: watch, check, verdict, sites;
// ABI 59). This file opens the page, reads where it landed, keeps the list
// (configuration, `robotBrowser.sites`), the results (browsers/sites.json)
// and the pages a look has open (browsers/look-pages.json), and sends the
// notice. What a page shows is never read.
const fs = require('node:fs')
const path = require('node:path')
const cdp = require('./cdp')
const { browserStep } = require('./agent/privatecore')
const { tzOffsetMin, normalizeTz } = require('./core/time')

// How long a page may take to load, how long its address must stand still
// after, and how long that may take; how often it is read.
const LOAD_WAIT_MS = 20_000
const SETTLE_MS = 3_000
const SETTLE_MAX_MS = 10_000
const READ_EVERY_MS = 500
// How long the browser may take to accept a connection (src/cdp.js): one
// that never completes it would hold the look, and with it the browser, open.
const { CONNECT_WAIT_MS, connectWithin } = cdp
// What the overview is told is kept this long (it is asked for often, and
// the browser's state costs a call to the system).
const HEALTH_KEEP_MS = 10_000
// How soon the timer comes back when a look could not be planned.
const RETRY_MS = 60_000
// How many pages left open are remembered at most (a look has one open at a time).
const PAGES_KEPT = 20

const isObj = v => v && typeof v === 'object' && !Array.isArray(v)
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
class Interrupted extends Error {}
const ID = /^[A-Za-z0-9-]+$/
const BROWSER_PATH = '/devtools/browser/'
// The browser's own connection, when `browserUrl` answers with it: its
// address, and the id of this run of the browser (a new one each start).
async function ownEndpoint(browserUrl, probe) {
  const port = new URL(browserUrl).port
  const v = await probe(browserUrl, { timeoutMs: 1500 })
  const ws = new URL(v.webSocketDebuggerUrl)
  if (ws.origin !== `ws://127.0.0.1:${port}` || !ws.pathname.startsWith(BROWSER_PATH)) throw new Error('the browser answered with an address that is not its own')
  return { ws, port, run: ws.pathname.slice(BROWSER_PATH.length) }
}

// Opens `url` in a background page of the browser at `browserUrl` and gives
// the address it came to rest on, or null when it did not load. The page is
// closed again. `used()` true stops it: someone began to use the browser.
// `pages`: told of the page as soon as it is open (`opened(run, id)`), and
// at the end whether it was closed (`ended(id, closed)`).
async function landedAt(browserUrl, url, { used = () => false, session = (ws, opts) => new cdp.CdpSession(ws, opts),
  probe = cdp.versionInfo, wait = pause, now = Date.now, connectMs = CONNECT_WAIT_MS, pages = null } = {}) {
  const { ws, port, run } = await ownEndpoint(browserUrl, probe)
  const browser = session(ws.href, { timeoutMs: 5000 })
  await connectWithin(browser, connectMs)
  let targetId = ''
  let page = null
  let noted = false
  try {
    targetId = (await browser.call('Target.createTarget', { url: 'about:blank', background: true })).targetId || ''
    if (!ID.test(targetId)) throw new Error('the browser opened no page')
    // Noted before anything else: a service stopped from here on leaves it open.
    if (pages) { pages.opened(run, targetId); noted = true }
    // A slow site may take its time to answer at all.
    page = session(`ws://127.0.0.1:${port}/devtools/page/${targetId}`, { timeoutMs: LOAD_WAIT_MS })
    await connectWithin(page, connectMs)
    await page.call('Page.enable')
    // Listened for before the page is sent anywhere: the answer to the next
    // call and the load can arrive together, and a listener set after the
    // answer would miss it (the page would count as one that never loaded).
    // The empty page's own load is long past by now.
    let loaded = false
    page.on('Page.loadEventFired', () => { loaded = true })
    const nav = await page.call('Page.navigate', { url })
    if (nav.errorText) return null
    for (const start = now(); !loaded; ) {
      if (used()) throw new Interrupted()
      if (now() - start >= LOAD_WAIT_MS) return null
      await wait(READ_EVERY_MS)
    }
    // A page may move on by itself once loaded (a sign-in page it sends the
    // browser to): its address is taken once it has stood still.
    let last = '', since = now()
    for (const start = now(); ; ) {
      if (used()) throw new Interrupted()
      let here = ''
      try { here = String((await page.call('Runtime.evaluate', { expression: 'location.href', returnByValue: true })).result?.value || '') } catch {}
      if (here !== last) { last = here; since = now() }
      else if (here && now() - since >= SETTLE_MS) return here
      if (now() - start >= SETTLE_MAX_MS) return here || null
      await wait(READ_EVERY_MS)
    }
  } finally {
    try { page?.close() } catch {}
    let closed = false
    if (targetId) { try { await browser.call('Target.closeTarget', { targetId }); closed = true } catch {} }
    if (noted) pages.ended(targetId, closed)
    try { browser.close() } catch {}
  }
}

// Closes the pages of `left` ({ run, target }: the run of the browser that
// opened each, and the page) that are still open in the browser at
// `browserUrl`, and gives the ids to forget: closed now, or not there to
// close. Only the very page that was opened is closed, in the very run of
// the browser that opened it, and only while nothing is attached to it (a
// person or a turn using it): a page of another run cannot be told from one
// a person opened, whatever its address. A browser that does not answer now
// forgets nothing; it is asked again later. Never wakes the browser.
async function closeLeftPages(browserUrl, left, { session = (ws, opts) => new cdp.CdpSession(ws, opts),
  probe = cdp.versionInfo, connectMs = CONNECT_WAIT_MS } = {}) {
  let own
  try { own = await ownEndpoint(browserUrl, probe) } catch { return [] }
  const gone = left.filter(p => p.run !== own.run).map(p => p.target)
  const mine = left.filter(p => p.run === own.run)
  if (!mine.length) return gone
  const browser = session(own.ws.href, { timeoutMs: 5000 })
  await connectWithin(browser, connectMs)
  try {
    const infos = (await browser.call('Target.getTargets')).targetInfos
    const open = Array.isArray(infos) ? infos : []
    for (const p of mine) {
      const t = open.find(x => isObj(x) && x.targetId === p.target)
      if (!t || t.type !== 'page') { gone.push(p.target); continue }
      if (t.attached) continue
      try { await browser.call('Target.closeTarget', { targetId: p.target }); gone.push(p.target) } catch {}
    }
  } finally { try { browser.close() } catch {} }
  return gone
}

function createBrowserSites({ browser, stateDir, getConfig, writeConfig, notify = async () => {}, chatLang = () => 'zh',
  land = landedAt, closeLeft = closeLeftPages, now = Date.now, log = () => {},
  timers = { set: (fn, ms) => setTimeout(fn, ms), clear: id => clearTimeout(id) } } = {}) {
  if (!browser || !stateDir || !path.isAbsolute(stateDir)) throw new Error('The sign-in look needs the robot browser and an absolute data directory')
  const file = path.join(stateDir, 'browsers', 'sites.json')
  const pagesFile = path.join(stateDir, 'browsers', 'look-pages.json')
  let timer = null
  let running = false
  // When this process last ended a look (or gave one up): kept here as well
  // as on disk, so a disk that cannot be written does not wake the browser
  // again and again.
  let tried = 0
  let health = { at: 0, value: null }

  const kept = () => {
    const list = getConfig()?.robotBrowser?.sites
    return (Array.isArray(list) ? list : []).filter(s => isObj(s) && typeof s.url === 'string' && s.url &&
      typeof s.base === 'string' && s.base && typeof s.name === 'string' && s.name)
  }
  const tz = () => normalizeTz(getConfig()?.timezone)
  function readState() {
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'))
      return { lastMs: Number.isSafeInteger(d?.lastMs) ? d.lastMs : null, sites: isObj(d?.sites) ? d.sites : {} }
    } catch { return { lastMs: null, sites: {} } }
  }
  function writeState(state) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
    fs.renameSync(tmp, file)
    health.at = 0
  }
  const resultOf = (state, url) => {
    const r = state.sites[url]
    return { state: r?.state === 'out' ? 'out' : 'in', atMs: Number.isSafeInteger(r?.atMs) ? r.atMs : null }
  }

  // The pages a look has open, noted on disk until each is closed: a service
  // stopped in the middle of a look leaves its page open, and the browser
  // brings it back each time it starts again. `open`: the ones this process
  // has open now, never closed from the note.
  const open = new Set()
  function readPages() {
    try {
      const d = JSON.parse(fs.readFileSync(pagesFile, 'utf8'))
      return (Array.isArray(d?.pages) ? d.pages : []).filter(p => isObj(p) && ID.test(String(p.run)) && ID.test(String(p.target)))
    } catch { return [] }
  }
  function writePages(list) {
    if (!list.length) { fs.rmSync(pagesFile, { force: true }); return }
    fs.mkdirSync(path.dirname(pagesFile), { recursive: true, mode: 0o700 })
    const tmp = `${pagesFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ pages: list.slice(-PAGES_KEPT) }), { mode: 0o600 })
    fs.renameSync(tmp, pagesFile)
  }
  // Read again each time: a page noted meanwhile keeps its line.
  const forget = ids => {
    try { writePages(readPages().filter(p => !ids.includes(p.target))) } catch (error) {
      log(`robot browser: the note of a look's pages was not written: ${error?.message || error}`)
    }
  }
  const pages = {
    opened(run, target) {
      open.add(target)
      try { writePages([...readPages().filter(p => p.target !== target), { run, target }]) } catch (error) {
        log(`robot browser: the page of a look was not noted: ${error?.message || error}`)
      }
    },
    // One that could not be closed stays noted, and is closed later.
    ended(target, closed) { open.delete(target); if (closed) forget([target]) },
  }
  // Closes what an earlier look left open, while the browser that has it
  // runs; it is never woken for this.
  async function sweep() {
    const left = readPages().filter(p => !open.has(p.target))
    const url = left.length ? browser.url() : null
    if (!url) return
    const gone = await closeLeft(url, left)
    if (gone.length) forget(gone)
  }

  // What the console shows: the overview's line, the rows, how long they keep.
  // `fresh`: the browser's state is asked of the system again. A turn's tool
  // call wakes the browser from another process, and what this one last knew
  // (not running) would read as a browser that failed to start.
  async function list({ fresh = false } = {}) {
    const v = await browser.view({ fresh })
    const state = readState()
    return browserStep({ type: 'sites', checked: v.checked, state: v.state, reason: v.reason,
      sites: kept().map(s => ({ url: s.url, name: s.name, ...resultOf(state, s.url) })) })
  }
  // The overview's line alone, kept a moment.
  async function healthLine() {
    if (now() - health.at < HEALTH_KEEP_MS) return health.value
    let value = null
    try { value = (await list({ fresh: true })).health } catch (error) { log(`robot browser line unavailable: ${error?.message || error}`) }
    health = { at: now(), value }
    return value
  }

  // Keeps an address: the browser is woken, the address opened, and where it
  // lands is what a signed-in browser lands on from now on. { ok: true, url,
  // name, base } or { ok: false, reason: 'url' | 'full' | 'load' | 'off' |
  // 'foreign' | 'start' }.
  async function add(url, { chat = '' } = {}) {
    const others = count => browserStep({ type: 'watch', url: String(url || ''), landed: null, count })
    let asked = others(0)
    if (!asked.ok) return asked
    asked = others(kept().filter(s => s.url !== asked.url).length)
    if (!asked.ok) return asked
    const woke = await browser.wake()
    if (!woke.ok) return { ok: false, reason: woke.reason || 'start' }
    let landed = null
    try { landed = await land(woke.url, asked.url, { pages }) } catch (error) { log(`robot browser: ${asked.url} was not opened: ${error?.message || error}`) }
    const made = browserStep({ type: 'watch', url: asked.url, landed: landed || '', count: kept().filter(s => s.url !== asked.url).length })
    if (!made.ok) return made
    const groups = getConfig()?.groups
    const entry = { url: made.url, base: made.base, name: made.name, ...(chat && isObj(groups) && isObj(groups[chat]) ? { chat } : {}) }
    writeConfig(raw => {
      const rb = isObj(raw.robotBrowser) ? raw.robotBrowser : {}
      const list = (Array.isArray(rb.sites) ? rb.sites : []).filter(s => !(isObj(s) && s.url === entry.url))
      raw.robotBrowser = { ...rb, sites: [...list, entry] }
    })
    const state = readState()
    state.sites[entry.url] = { state: 'in', atMs: now() }
    writeState(state)
    void tick()
    return { ok: true, url: entry.url, name: entry.name, base: entry.base }
  }
  // Drops an address. { ok: true, removed } or { ok: false, reason: 'url' }.
  function remove(url) {
    const asked = browserStep({ type: 'watch', url: String(url || ''), landed: null, count: 0 })
    if (!asked.ok) return asked
    const was = kept().find(s => s.url === asked.url)
    const had = !!was
    if (had) {
      writeConfig(raw => {
        const rb = isObj(raw.robotBrowser) ? raw.robotBrowser : {}
        raw.robotBrowser = { ...rb, sites: (Array.isArray(rb.sites) ? rb.sites : []).filter(s => !(isObj(s) && s.url === asked.url)) }
      })
      const state = readState()
      delete state.sites[asked.url]
      writeState(state)
    }
    return { ok: true, removed: had, ...(had ? { name: was.name } : {}) }
  }
  const stillKept = site => kept().some(s => s.url === site.url && s.base === site.base)

  // One look at every kept address. A result is written before its notice is
  // sent: a stop in between loses the notice, it is never sent twice.
  async function look(url, used) {
    for (const site of kept()) {
      if (used()) return false
      if (!stillKept(site)) continue
      let landed = null
      try { landed = await land(url, site.url, { used, pages }) } catch (error) {
        if (error instanceof Interrupted) return false
        log(`robot browser: ${site.name} was not looked at: ${error?.message || error}`)
      }
      // Dropped, or kept anew, while its page was read: what was read is no longer its result.
      if (!stillKept(site)) continue
      // Read again for each address: one kept or dropped meanwhile keeps its own result.
      const state = readState()
      const was = resultOf(state, site.url).state
      let lang = 'zh'
      try { lang = site.chat && chatLang(site.chat) === 'en' ? 'en' : 'zh' } catch {}
      const v = browserStep({ type: 'verdict', name: site.name, base: site.base, landed, was, lang })
      if (!v.seen) continue
      state.sites[site.url] = { state: v.state, atMs: now() }
      writeState(state)
      if (v.state !== was) log(`robot browser: ${site.name} is signed ${v.state}`)
      if (v.notice && site.chat) {
        try { await notify(site.chat, v.notice) } catch (error) { log(`robot browser: the notice for ${site.name} was not sent: ${error?.message || error}`) }
      }
    }
    return true
  }
  const ended = () => {
    tried = now()
    try { const state = readState(); state.lastMs = tried; writeState(state) } catch (error) {
      log(`robot browser: the time of the look was not written: ${error?.message || error}`)
    }
  }
  const lastLook = () => Math.max(readState().lastMs || 0, tried) || null

  function schedule(ms) {
    if (timer) { timers.clear(timer); timer = null }
    if (ms === null || ms === undefined) return
    timer = timers.set(() => { timer = null; void tick() }, ms)
    timer?.unref?.()
  }
  // Asks the core whether to look now. `closing`: the browser is about to be
  // closed as unused (asked by it, just before).
  let under = null
  function tick({ closing = false } = {}) {
    // One at a time. A timer that came due meanwhile is set again when the
    // look under way ends (below). The ask as the browser closes is not
    // dropped: late in the day it is the only one that can look, so it waits
    // for the one under way (a timer's, a moment long) and then asks.
    if (running) return closing ? under.then(() => tick({ closing })) : Promise.resolve()
    running = true
    under = ask(closing)
    return under
  }
  async function ask(closing) {
    let afterMs = RETRY_MS
    try {
      // First what an earlier look left open: at the service's start, before
      // this look, and before the browser closes and keeps it for its next start.
      try { await sweep() } catch (error) { log(`robot browser: pages an earlier look left open were not closed: ${error?.message || error}`) }
      // Asked of the system each time, as the browser closes too: a turn's tool
      // call wakes it from another process, and what this one last knew would
      // say it sleeps, so the look as it closes would not run.
      const v = await browser.view()
      const d = browserStep({ type: 'check', sites: kept().length, nowMs: now(), offsetMin: tzOffsetMin(tz(), now()),
        lastMs: lastLook(), state: v.state, closing })
      afterMs = d.afterMs
      if (!d.run) return
      if (d.wake) {
        // One try a day, whatever comes of it: a browser that did not start,
        // or a look that broke, is not tried again and again (each try puts
        // a window on the screen). Only a use that stopped it leaves the
        // rest for when the browser next closes unused.
        let whole = true
        let r = { ok: true }
        try { r = await browser.borrow(async (url, used) => { whole = false; whole = await look(url, used) }) } catch (error) {
          whole = true
          log(`robot browser: the look at sign-ins failed: ${error?.message || error}`)
        }
        if (!r.ok || whole) ended()
        if (!r.ok) log(`robot browser: it did not start for the look at sign-ins (${r.reason})`)
      } else {
        const mine = browser.lastUse()
        if (await look(browser.url(), () => browser.lastUse() !== mine)) ended()
      }
    } catch (error) {
      log(`robot browser: the look at sign-ins failed: ${error?.message || error}`)
    } finally {
      running = false
      // A timer always stands after: a look as the browser closes keeps the
      // one that is set, and sets one when it came due meanwhile and found
      // this look under way.
      if (!closing || !timer) schedule(afterMs)
    }
  }

  return { list, healthLine, add, remove, tick,
    start: () => { browser.setBeforeSleep(() => tick({ closing: true })); void tick() },
    stop: () => schedule(null) }
}

// Sends the notice of a lost sign-in to the conversation that asked for the
// address: a card where the platform takes one, else text. A conversation
// that is gone, paused or held is not told.
async function sendNotice({ platform, cfg, chatId, notice, held = null, lang = 'zh', log = () => {},
  deliver = require('./platform/noticesend').deliverNotice }) {
  const group = cfg?.groups?.[chatId]
  const isHeld = held instanceof Map ? held.has(chatId) : false
  if (!platform || !isObj(group) || group.paused || isHeld) { log(`the notice "${notice.title}" was not sent: its conversation is not served now`); return false }
  const { redact } = require('./core/redact')
  const r = await deliver(platform, chatId, { tone: 'action', title: notice.title, body: notice.body, ...(lang === 'en' ? { label: 'Reminder' } : {}) },
    { redact: text => redact(text, { pii: group.redactPii !== false }), log })
  if (!r || r.result == null) { log(`the notice "${notice.title}" was not delivered`); return false }
  return true
}

module.exports = { createBrowserSites, landedAt, closeLeftPages, sendNotice, Interrupted }
