'use strict'
// Model endpoints: what a card reaches, and which endpoint hosts leave the
// service's proxy. Read and probed here: the card's own endpoint, the one
// Claude Code's settings name for every run on this machine, and how each
// host's direct connection has gone. What a card is, what a turn on it
// carries and which hosts are excepted from the proxy are the built-in
// core's answers (`endpointStep`); this file only reads, tries and counts.
// How often a host is tried again is this file's own probe cache.
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const tls = require('node:tls')
const { endpointStep } = require('./agent/privatecore')
const { proxyFromEnv } = require('./core/proxy')

// The endpoint a turn on the card really uses: the card's own variables are
// applied after its fields (src/agent/claudecode.js), so one named there wins.
const cardEndpoint = provider => String((provider && ((provider.env && provider.env.ANTHROPIC_BASE_URL) || provider.baseUrl)) || '')
// The key that goes there, by the same precedence: a card whose variables name another endpoint may name its key too,
// and the one in its field then belongs elsewhere. '' when there is none written out (`env:NAME` is not read here).
const cardKey = provider => {
  const p = provider || {}, own = p.env || {}
  const key = own.ANTHROPIC_AUTH_TOKEN || p.apiKey || own.ANTHROPIC_API_KEY
  return typeof key === 'string' && !key.startsWith('env:') ? key : ''
}

// The endpoint in Claude Code's own settings (`env.ANTHROPIC_BASE_URL` of
// <home>/.claude/settings.json), '' when there is none. Read only for a home
// the caller names: a trial run or a test never looks at a real home. Kept
// until the file changes.
const settingsSeen = new Map() // file -> { mtimeMs, size, endpoint }
function settingsEndpoint(home, { readFile = fs.readFileSync, stat = fs.statSync } = {}) {
  if (!home) return ''
  const file = path.join(home, '.claude', 'settings.json')
  try {
    const { mtimeMs, size } = stat(file)
    const hit = settingsSeen.get(file)
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.endpoint
    const parsed = JSON.parse(String(readFile(file, 'utf8')))
    const value = parsed && typeof parsed === 'object' && parsed.env && typeof parsed.env === 'object' ? parsed.env.ANTHROPIC_BASE_URL : ''
    const endpoint = typeof value === 'string' ? value.trim() : ''
    settingsSeen.set(file, { mtimeMs, size, endpoint })
    return endpoint
  } catch { settingsSeen.delete(file); return '' }
}

// What a card is and what a turn on it carries: { kind, thirdParty, host,
// env, settings }. `home` is the account's home when the service gives it.
function cardRoute(provider, { home = '', io } = {}) {
  const runner = provider && provider.runner === 'codex' ? 'codex' : 'claude'
  return endpointStep({ type: 'card', runner, cardEndpoint: cardEndpoint(provider),
    settingsEndpoint: runner === 'claude' ? settingsEndpoint(home, io) : '' })
}

// Whether an endpoint's host answers a connection that does not go through
// any proxy: the connection (with TLS for https) is made here and one request
// line is written by hand, so no agent and no proxy variable is involved. The
// first byte of an answer within the limit counts; nothing is sent but the
// host name.
const PROBE_MS = 2000
function directAnswers(url, { timeoutMs = PROBE_MS, connect = { net: net.connect, tls: tls.connect } } = {}) {
  return new Promise((resolve) => {
    let target
    try { target = new URL(url) } catch { return resolve(false) }
    const secure = target.protocol === 'https:'
    if (!secure && target.protocol !== 'http:') return resolve(false)
    const host = target.hostname.replace(/^\[|\]$/g, '')
    const port = Number(target.port) || (secure ? 443 : 80)
    let socket, settled = false
    const done = (ok) => { if (settled) return; settled = true; clearTimeout(timer); try { socket && socket.destroy() } catch {} resolve(ok) }
    const timer = setTimeout(() => done(false), timeoutMs)
    const ask = () => { try { socket.write(`HEAD / HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`) } catch { done(false) } }
    try {
      socket = secure ? connect.tls({ host, port, ...(net.isIP(host) ? {} : { servername: host }) }, ask) : connect.net({ host, port }, ask)
    } catch { return done(false) }
    socket.once('data', () => done(true))
    socket.once('error', () => done(false))
    socket.once('close', () => done(false))
  })
}

// Keeps the service's proxy exceptions in step with the model cards. With a
// proxy in use, each third-party endpoint is tried directly and its misses
// are counted; the core says which hosts join the exceptions the service has,
// and the answer is written to this process's environment, which every turn
// inherits and the service's proxied requests (src/core/proxy.js) read.
// Without a proxy nothing is tried and nothing is written.
//   cards()  the model cards in use now
//   home     the account's home (for Claude Code's own settings)
// A host is tried again after `againMs`; one that answered before and has
// just missed once, or that has never answered, is tried again sooner
// (`soonMs`), so the core's answer for it settles within minutes either way.
// The first time it is tried up to FIRST_TRIES times at once: on a slow line a
// single miss at the start would leave its turns behind the proxy, which may
// not even be running.
const FIRST_TRIES = 3, AGAIN_MS = 10 * 60_000, SOON_MS = 2 * 60_000, EVERY_MS = 60_000
function createDirectRoute({ env = process.env, cards = () => [], home = '', probe = directAnswers, now = Date.now,
  log = () => {}, againMs = AGAIN_MS, soonMs = SOON_MS, everyMs = EVERY_MS } = {}) {
  // The exceptions the service has apart from the hosts added here: what it
  // started with, or what was written since by someone else (a proxy saved in
  // the console is applied to this process with its own list). The two
  // spellings of the variable are kept apart: a terminal may have set one and
  // the saved configuration the other, and each keeps its own entries. One
  // that is not set follows the other.
  const KEYS = ['NO_PROXY', 'no_proxy']
  const own = key => { const value = env[key]; return value && String(value).trim() ? String(value).trim() : '' }
  const lists = Object.fromEntries(KEYS.map((key, i) => { const start = own(key) || own(KEYS[1 - i]); return [key, { base: start, last: start }] }))
  const seen = new Map() // host -> { url, at, misses: null|number, pending }
  let timer = null

  function endpoints() {
    const out = new Map() // host -> url
    for (const provider of cards()) {
      if (!provider || provider.hidden) continue
      let route
      try { route = cardRoute(provider, { home }) } catch { continue }
      if (!route.thirdParty || !route.host || out.has(route.host)) continue
      const url = cardEndpoint(provider) || settingsEndpoint(home)
      // Tried and excepted only when the address read here names the host the
      // core read: an oddly written endpoint is left behind the proxy.
      let named = ''
      try { named = new URL(url).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase() } catch { continue }
      if (named !== route.host) continue
      out.set(route.host, url)
    }
    return out
  }

  function apply(hosts) {
    const endpoints = [...hosts.keys()].map(host => ({ host, misses: seen.has(host) ? seen.get(host).misses : null }))
    const now = KEYS.map(own) // both read before either is written
    let changed = null
    KEYS.forEach((key, i) => {
      const list = lists[key]
      // Someone else wrote the list since: that is the service's list now.
      const current = now[i] || now[1 - i]
      if (current !== list.last) { list.base = current; list.last = current }
      const answer = endpointStep({ type: 'direct', proxy: proxyFromEnv(env), base: list.base, endpoints })
      if (answer.noProxy === list.last) return
      list.last = answer.noProxy
      if (answer.noProxy) env[key] = answer.noProxy; else delete env[key]
      changed = answer
    })
    if (changed) log(changed.added.length ? `model endpoints reached without the proxy: ${changed.added.join(', ')}` : 'model endpoints all go through the proxy again')
  }

  // One pass: try what is due, apply what is known. Resolves when the tries
  // started here have answered.
  async function refresh() {
    if (!proxyFromEnv(env)) return
    let hosts
    try { hosts = endpoints() } catch (error) { log(`model endpoints not read: ${error?.message || String(error)}`); return }
    const due = []
    for (const [host, url] of hosts) {
      const entry = seen.get(host) || { url, at: 0, misses: null, pending: false }
      seen.set(host, entry); entry.url = url
      const age = now() - entry.at
      if (!entry.pending && (!entry.at || age >= (entry.misses === 1 || entry.misses === null ? soonMs : againMs))) due.push(entry)
    }
    try { apply(hosts) } catch (error) { log(`proxy exceptions not decided: ${error?.message || String(error)}`) }
    if (!due.length) return
    await Promise.all(due.map(async (entry) => {
      entry.pending = true
      let ok = false
      for (let left = entry.at ? 1 : FIRST_TRIES; left > 0 && !ok; left--) { try { ok = await probe(entry.url) === true } catch { ok = false } }
      entry.pending = false; entry.at = now()
      // The fact the core is given: null until a try has answered, then the
      // misses in a row since the last answer.
      if (ok) entry.misses = 0
      else if (entry.misses !== null) entry.misses = Math.min(entry.misses + 1, 1000)
    }))
    try { apply(hosts) } catch (error) { log(`proxy exceptions not decided: ${error?.message || String(error)}`) }
  }

  return {
    refresh,
    start() { if (timer) return; refresh().catch(() => {}); timer = setInterval(() => { refresh().catch(() => {}) }, everyMs); timer.unref?.() },
    stop() { if (timer) clearInterval(timer); timer = null },
    current: () => lists.NO_PROXY.last,
  }
}

module.exports = { cardEndpoint, cardKey, settingsEndpoint, cardRoute, directAnswers, createDirectRoute }
