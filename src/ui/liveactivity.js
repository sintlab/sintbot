'use strict'

// An observational read model, never an execution/recovery authority. All
// terminal labels are supplied by the existing acknowledged engine paths.
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { redact } = require('../core/redact')
const LIMIT = 256, TEXT = 16384, FILE_LIMIT = 12 * 1024 * 1024, LIVE_MS = 100
const CLOSED = new Set(['answered', 'silent', 'stopped', 'recalled', 'timeout', 'error', 'not-started', 'unknown'])
const clean = (s, n = TEXT) => redact(String(s || ''), { pii: false }).slice(0, n)
const finite = n => Number.isFinite(n) && n >= 0
// The subagents a turn started, as the core settled them: numbers only, and
// nothing at all for a turn that started none.
function subsOf(subs) {
  if (!subs || typeof subs !== 'object' || !finite(subs.n) || subs.n <= 0) return null
  const out = { n: subs.n }
  if (finite(subs.depth)) out.depth = subs.depth
  if (finite(subs.failed)) out.failed = subs.failed
  const t = subs.tokens
  if (t && typeof t === 'object') {
    const tokens = {}
    for (const key of ['in', 'out', 'cr', 'cw']) if (finite(t[key])) tokens[key] = t[key]
    if (Object.keys(tokens).length) out.tokens = tokens
  }
  return out
}

// Who is working in a running turn, as the engine told it (the binary core's
// rows, src/core/v2engine.js consoleAgents): bounded and covered like the
// rest of the row, and saved with it. While it runs the row has the rows and
// every subagent so far; when it ends the subagents it started stay with it
// as `subagents` (how long each ran and whether it ended), the rows go.
const MAX_ROWS = 40, MAX_LISTED = 50
const when = n => Number.isFinite(n) && n >= 0 ? n : null
function agentsOf(agents) {
  if (!agents || typeof agents !== 'object' || !Array.isArray(agents.rows)) return null
  return { total: finite(agents.total) ? agents.total : 0, running: finite(agents.running) ? agents.running : 0,
    rows: agents.rows.slice(0, MAX_ROWS).filter(r => r && typeof r === 'object').map(r => ({ role: r.role === 'main' ? 'main' : 'sub',
      lead: clean(r.lead, 40), model: clean(r.model, 80), effort: clean(r.effort, 20), speed: r.speed === 'fast' ? 'fast' : '',
      title: clean(r.title, 160), since: when(r.since) })) }
}
// Past MAX_LISTED the ones that did not finish are kept first, then in the order they began.
function listOf(list) {
  const all = (Array.isArray(list) ? list : []).filter(a => a && typeof a === 'object')
  const kept = all.length <= MAX_LISTED ? all : [...all.filter(a => a.done !== true), ...all.filter(a => a.done === true)].slice(0, MAX_LISTED).sort((x, y) => all.indexOf(x) - all.indexOf(y))
  return kept.map(a => ({
    title: clean(a.title, 160), model: clean(a.model, 80), effort: clean(a.effort, 20), since: when(a.since), ms: when(a.ms), done: a.done === true }))
}

// onClose({ status, err }) hears each turn the moment its row closes (once per
// row; a restart's 'unknown' marking of rows left open is not a close here).
// onTurn(row) is handed a copy of each closed row to keep elsewhere (the
// conversation record); a row it answers true for is marked `recorded`, which
// is saved with the rows. At load every closed row not yet recorded, those a
// restart marked 'unknown' included, is handed over once, oldest first: what
// an earlier run could not keep, or ran before there was anywhere to keep it.
function createLiveActivity({ file, now = Date.now, log = () => {}, canWrite = () => true, onClose = null, onTurn = null } = {}) {
  const epoch = randomUUID(), rows = new Map(), aliases = new Map(), contexts = new Map(), listeners = new Set()
  let revision = 0, timer, saveTimer, saving = Promise.resolve(), writing = false, dirty = false, storageError = false
  const key = (chatId, id) => chatId + ':' + id
  // What a running task has said so far. In memory only: never saved with the
  // rows and never written to a conversation's record (the answer is, when
  // the task ends). The page is told a few times a second, and only the part
  // that changed: `at` is where the text starts to differ from the last told.
  const live = new Map(), liveListeners = new Set()
  let liveTimer = null
  // The run at the very end may be the first half of a credential that the
  // rest will complete, and only a whole one is recognised and covered: a run
  // that looks like a token (digits or token marks, or long) or follows a
  // word that names one waits for what comes after it.
  // Read back from the end one character at a time (a pattern anchored at
  // the end costs the square of a long run). Text past twice the length the
  // page is shown is never shown, so it is not looked at.
  const TOKEN_CHAR = /[A-Za-z0-9_\-+/=.:@%]/
  function settled(whole, pii) {
    const raw = whole.length > TEXT * 2 ? whole.slice(0, TEXT * 2) : whole
    let from = raw.length
    while (from > 0 && TOKEN_CHAR.test(raw[from - 1])) from--
    const tail = raw.slice(from), before = raw.slice(0, from)
    const risky = tail && (/[0-9_\-+/=:@%]/.test(tail) || tail.length >= 16 ||
      /(?:bearer|key|token|secret|password|passwd)\W{0,3}$/i.test(before.slice(-24)))
    // Covered as the card covers it: phone numbers and emails too unless the
    // conversation shows them.
    return redact(risky ? before : raw, { pii }).slice(0, TEXT)
  }
  function said(row, text, pii) {
    const k = key(row.chatId, row.id), entry = live.get(k) || { chatId: row.chatId, id: row.id, raw: '', told: '', pii: true }
    if (entry.raw === text && entry.pii === pii) return
    entry.raw = text; entry.pii = pii; live.set(k, entry)
    if (!liveTimer) liveTimer = setTimeout(tell, LIVE_MS).unref()
  }
  function tell() {
    liveTimer = null
    for (const entry of live.values()) {
      const next = settled(entry.raw, entry.pii)
      if (next === entry.told) continue
      const max = Math.min(next.length, entry.told.length)
      let at = 0
      while (at < max && next.charCodeAt(at) === entry.told.charCodeAt(at)) at++
      // Never between the two halves of one character.
      if (at > 0 && (next.charCodeAt(at - 1) & 0xfc00) === 0xd800) at--
      entry.told = next
      for (const fn of liveListeners) { try { fn({ chatId: entry.chatId, id: entry.id, at, text: next.slice(at), size: next.length }) } catch {} }
    }
  }
  const locate = (chatId, id) => rows.get(aliases.get(key(chatId, id)) || key(chatId, id))
  function changed(urgent = false) {
    revision++; dirty = true
    if (!timer) timer = setTimeout(() => {
      timer = null
      for (const fn of listeners) { try { fn() } catch {} }
    }, urgent ? 0 : 150).unref()
    persist()
  }
  // Saved later with the rows, without telling the page anything changed.
  function persist() {
    dirty = true
    if (!saveTimer && file) saveTimer = setTimeout(() => { saveTimer = null; void flush() }, 1000).unref()
  }
  // A failing or refusing onTurn leaves the row unrecorded and nothing else.
  function handOver(row) {
    if (typeof onTurn !== 'function' || row.recorded === true) return
    let kept = false
    try { kept = onTurn(structuredClone(row)) === true } catch { kept = false }
    if (kept) { row.recorded = true; persist() }
  }
  function touch(row, urgent = false, details = true) {
    row.updatedAt = now(); row.revision = revision + 1
    if (details) row.detailRevision = row.revision
    changed(urgent)
    while (rows.size > LIMIT) {
      const oldest = [...rows.values()].sort((a, b) => Number(!CLOSED.has(a.status)) - Number(!CLOSED.has(b.status)) || a.updatedAt - b.updatedAt)[0]
      rows.delete(key(oldest.chatId, oldest.id)); live.delete(key(oldest.chatId, oldest.id))
      for (const id of oldest.receiptIds) aliases.delete(key(oldest.chatId, id))
    }
  }
  function receive({ chatId, receiptId, sourceMessageId, text, sender, acceptedAt }) {
    if (locate(chatId, receiptId)) return
    const row = { id: receiptId, chatId, receiptIds: [receiptId], ts: acceptedAt || now(),
      status: 'queued', text: clean(text, 160), sender: clean(sender, 120),
      messages: [{ id: receiptId, sourceMessageId: typeof sourceMessageId === 'string' ? sourceMessageId : null,
        text: clean(text), sender: clean(sender, 120), state: 'accepted' }],
      truncated: String(text || '').length > TEXT, reply: '', tools: [], milestones: [] }
    rows.set(key(chatId, receiptId), row); touch(row, true)
  }
  function merge(chatId, parentId, ids, state) {
    const row = locate(chatId, parentId)
    if (!row) return
    for (const id of ids) {
      const child = locate(chatId, id)
      if (child && child !== row) {
        row.messages.push(...child.messages)
        row.receiptIds.push(...child.receiptIds)
        rows.delete(key(chatId, child.id))
      }
      if (!row.receiptIds.includes(id)) row.receiptIds.push(id)
      aliases.set(key(chatId, id), key(chatId, row.id))
      const msg = row.messages.find(m => m.id === id)
      if (msg) msg.state = state
    }
    // Bound the entire message body, not only each message, and disclose loss.
    let budget = TEXT
    if (row.messages.length > 64) row.truncated = true
    row.messages = row.messages.slice(0, 64).map(m => {
      const text = m.text.slice(0, budget); budget -= text.length
      if (text !== m.text) row.truncated = true
      return { ...m, text }
    })
    touch(row, true)
    return row
  }
  function start({ chatId, receiptId, receiptIds, generation, sessionId, model, effort, runner, project }) {
    const row = merge(chatId, receiptId, receiptIds || [receiptId], 'landed')
    if (!row) return
    row.status = 'running'; row.generation = generation
    row.startedAt ||= now(); row.sessionId = sessionId || null
    Object.assign(row, { model: clean(model, 120), effort: clean(effort, 40), runner, project: clean(project, 120) })
    const prior = contexts.get(chatId)
    if (!prior || prior.sessionId !== sessionId) contexts.delete(chatId)
    else contexts.set(chatId, { ...prior, generation, quality: 'previous' })
    touch(row, true)
  }
  function observe({ chatId, receiptId, generation, event, doing, doingEn, milestones, agents, alive = false, text, pii = true }) {
    const row = locate(chatId, receiptId)
    if (!row || row.generation !== generation || CLOSED.has(row.status)) return
    if (typeof text === 'string') said(row, text, pii !== false)
    if (event.sessionId) row.sessionId = event.sessionId
    const compact = event.type === 'system' && event.subtype === 'compact' || event.contextCompacted && !event.contextTokens
    const measured = finite(event.contextTokens) && event.contextSampled !== false
    if (compact || measured) {
      const prior = contexts.get(chatId)
      contexts.set(chatId, { sessionId: row.sessionId, generation,
        usedTokens: compact ? null : event.contextTokens,
        windowTokens: finite(event.contextWindowTokens) && event.contextWindowTokens > 0 ? event.contextWindowTokens : prior?.generation === generation ? prior.windowTokens : null,
        measuredAt: now(), quality: compact ? 'compacted' : 'reported', source: row.runner })
    }
    if (event.tools) {
      for (const tool of event.tools) {
        const name = clean(tool.name, 100), found = row.tools.find(t => t.name === name)
        if (found) found.count++
        else if (row.tools.length < 50) row.tools.push({ name, count: 1 })
      }
    }
    if (doing) row.doing = doing.map(x => clean(x, 160)).slice(-3)
    if (doingEn) row.doingEn = doingEn.map(x => clean(x, 160)).slice(-3)
    if (milestones) row.milestones = milestones.map(x => clean(x, 200)).slice(0, 24)
    const who = agentsOf(agents)
    if (who) { row.agents = who; row.agentList = listOf(agents.list) }
    // When it last did anything: the page says how long it has been quiet. A
    // turn that only thinks changes nothing else, so this alone is told at
    // most every 30 seconds.
    let aliveDue = false
    if (alive) { row.aliveAt = now(); aliveDue = !(row.aliveTold >= 0) || row.aliveAt - row.aliveTold >= 30_000 }
    // The rows carry no text of the answer while it is written (that is `said`, above): only milestones and tool descriptions.
    if (compact || measured || event.tools?.length || milestones || who || aliveDue) {
      if (row.aliveAt) row.aliveTold = row.aliveAt
      touch(row, compact, !!event.tools?.length || !!milestones || !!who)
    }
  }
  function finish({ chatId, receiptId, status, reply, err, tokens, sessionId, subs, milestones }) {
    const row = locate(chatId, receiptId)
    if (!row || CLOSED.has(row.status)) return
    row.status = status; row.endedAt = now(); row.ms = row.startedAt ? row.endedAt - row.startedAt : 0
    if (Array.isArray(milestones)) row.milestones = milestones.map(x => clean(x, 200)).slice(0, 24)
    // The subagents it started, each with how long it ran (one still running ran until now).
    if (row.agentList?.length) row.subagents = row.agentList.map(a => ({ ...a, ms: a.ms ?? (a.since != null ? Math.max(0, row.endedAt - a.since) : null) }))
    delete row.agents; delete row.agentList; delete row.aliveTold
    live.delete(key(row.chatId, row.id))
    row.reply = clean(reply); row.err = clean(err, 1000); row.tokens = tokens || null
    const subagents = subsOf(subs)
    if (subagents) row.subs = subagents
    row.truncated ||= String(reply || '').length > TEXT
    if (sessionId) row.sessionId = sessionId
    const ctx = contexts.get(chatId)
    if (ctx && ctx.generation === row.generation) {
      ctx.sessionId = row.sessionId; ctx.quality = ctx.quality === 'compacted' ? 'compacted' : 'previous'
    }
    touch(row, true)
    handOver(row)
    if (onClose) { try { onClose({ status, err: String(err || '') }) } catch {} }
  }
  function sending({ chatId, receiptId }) {
    const row = locate(chatId, receiptId)
    if (row && !CLOSED.has(row.status)) { row.status = 'sending'; touch(row, true) }
  }
  function unknown({ chatId }) {
    for (const row of rows.values()) if (row.chatId === chatId && !CLOSED.has(row.status)) {
      finish({ chatId, receiptId: row.id, status: 'unknown', err: '结果尚未确认，请查看群状态' })
    }
  }
  const summary = row => {
    const { messages, reply, tools, milestones, receiptIds, generation, sessionId, recorded, agents, agentList, subagents, aliveTold, ...rest } = row
    return { ...rest, preview: (row.err || reply || '').slice(0, 160), messageCount: messages.length,
      kind: CLOSED.has(row.status) ? 'done' : 'start', details: true }
  }
  function list({ chatId, status, offset = 0, limit = 30 } = {}) {
    const all = [...rows.values()].filter(r => (!chatId || r.chatId === chatId) && (!status || r.status === status))
      .sort((a, b) => Number(CLOSED.has(a.status)) - Number(CLOSED.has(b.status)) || b.ts - a.ts)
    offset = Math.max(0, Math.min(LIMIT, Number(offset) || 0)); limit = Math.max(1, Math.min(100, Number(limit) || 30))
    return { epoch, revision, storageError, total: all.length, activity: all.slice(offset, offset + limit).map(summary) }
  }
  function detail(chatId, id) {
    const row = locate(chatId, id)
    return row ? { epoch, revision: row.revision, ...structuredClone(row) } : null
  }
  function context(chatId, sessionId, busy = false, generation = null) {
    const c = contexts.get(chatId)
    if (!c || !(busy && generation && c.generation === generation) && (!sessionId || c.sessionId !== sessionId)) return null
    return { ...c, quality: busy ? c.quality : c.quality === 'reported' ? 'previous' : c.quality }
  }
  function flush() {
    clearTimeout(saveTimer); saveTimer = null
    if (writing) return saving
    if (!file || !dirty || !canWrite()) return saving
    dirty = false
    const data = JSON.stringify({ version: 1, rows: [...rows.values()], contexts: [...contexts] })
    writing = true
    saving = saving.then(async () => {
      if (!canWrite()) return
      if (Buffer.byteLength(data) > FILE_LIMIT) throw new Error('activity size limit')
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      const tmp = file + '.tmp'
      await fs.promises.writeFile(tmp, data, { mode: 0o600 })
      if (canWrite()) await fs.promises.rename(tmp, file)
      storageError = false
    }).catch(() => { storageError = true; log('Activity history could not be saved') })
      .finally(() => {
        writing = false
        if (dirty && !saveTimer) saveTimer = setTimeout(() => { saveTimer = null; void flush() }, 1000).unref()
      })
    return saving
  }
  if (file) {
    try {
      if (fs.statSync(file).size > FILE_LIMIT) throw new Error('activity size limit')
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (data.version !== 1 || !Array.isArray(data.rows) || data.rows.length > LIMIT) throw new Error('activity format')
      for (const row of data.rows) {
        if (!row || typeof row.id !== 'string' || typeof row.chatId !== 'string' || !Array.isArray(row.receiptIds) || !Array.isArray(row.messages)) continue
        if (!CLOSED.has(row.status)) { row.status = 'unknown'; row.err = '服务重启，结果需要核实' }
        rows.set(key(row.chatId, row.id), row)
        revision = Math.max(revision, Number(row.revision) || 0)
        for (const id of row.receiptIds) aliases.set(key(row.chatId, id), key(row.chatId, row.id))
      }
      for (const [id, value] of (data.contexts || []).slice(0, 32)) contexts.set(id, { ...value, quality: value.quality === 'compacted' ? 'compacted' : 'historical' })
    } catch (error) { if (error.code !== 'ENOENT') { storageError = true; log('Activity history could not be loaded') } }
    for (const row of [...rows.values()].filter(r => CLOSED.has(r.status) && r.recorded !== true).sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))) handOver(row)
  }
  return { receive, start, observe, finish, sending, unknown, merge, list, detail, context, flush,
    has: (chatId, id) => !!locate(chatId, id),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    // The text of a running task as last told: the next frame starts from it. '' when it has said nothing or is over.
    liveText(chatId, id) { const row = locate(chatId, id), entry = row && live.get(key(row.chatId, row.id)); return entry ? entry.told : '' },
    subscribeLive(fn) { liveListeners.add(fn); return () => liveListeners.delete(fn) },
    async close() { clearTimeout(timer); clearTimeout(liveTimer); listeners.clear(); liveListeners.clear(); live.clear(); await flush(); await flush(); clearTimeout(saveTimer) } }
}

module.exports = { createLiveActivity, clean }
