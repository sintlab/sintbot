'use strict'
// The images the console's conversation page shows that did not come from
// the console (src/ui/uploads.js keeps those): one a member sent in a Feishu
// group is fetched from Feishu the first time the page asks for it and kept
// here; one the service sent is kept as a copy when it went, with a line in
// the conversation's list of sent images. A folder per conversation under the
// data directory's media/. Nothing here runs on its own: no timer, no
// fetching ahead. Fetched copies share one cap and the least recently read go
// first; sent copies stay until the project's files are cleared.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

const SAFE_NAME = /^[A-Za-z0-9_-]{1,128}$/
const TOKEN = /^[A-Za-z0-9_-]{1,160}$/
const INBOX_NAME = /^(?!\.)[A-Za-z0-9_.-]{1,128}$/
const SENT_ID = /^[0-9a-f]{32}$/
const MAX_BYTES = 25 * 1024 * 1024
const CACHE_BYTES = 200 * 1024 * 1024
const FETCH_MS = 20e3
const MISS_MS = 10 * 60e3
const MAX_MISSES = 512
const AT_ONCE = 2
const TOUCH_MS = 60 * 60e3
const JOURNAL = 'sent.jsonl', JOURNAL_OLD = 'sent.1.jsonl', JOURNAL_BYTES = 256 * 1024
const MAX_SENT = 1000
const MAX_WAITING = 32
const SETTLE_MS = 5e3
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i

const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 32)
const nameOf = chatId => SAFE_NAME.test(chatId) ? chatId : createHash('sha256').update(chatId).digest('hex')

// What an image is, by its first bytes; '' when it is none of the four a page shows.
function sniff(head) {
  if (!head || head.length < 12) return ''
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png'
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
  if (head.toString('latin1', 0, 4) === 'GIF8') return 'image/gif'
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return ''
}
function headOf(file) {
  let fd
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); const head = Buffer.alloc(12); fs.readSync(fd, head, 0, 12, 0); return head } catch { return null } finally { if (fd !== undefined) try { fs.closeSync(fd) } catch {} }
}
// A folder of this account's own that is not a link to somewhere else.
function ownDir(folder) {
  try {
    const stat = fs.lstatSync(folder)
    return stat.isDirectory() && !stat.isSymbolicLink() && !(typeof process.getuid === 'function' && stat.uid !== process.getuid())
  } catch { return false }
}
// A plain file of this account's own, or null.
function plainFile(file) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null
    return stat
  } catch { return null }
}
function writeOnce(file, bytes) {
  const part = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '.part')
  fs.writeFileSync(part, bytes, { mode: 0o600 })
  fs.renameSync(part, file)
}

// An image the service sent, kept with the conversation: a copy, and a line
// in its list. For the group tools too, which run apart from the service and
// are given the data directory. Never throws: what fails is said in the log.
function noteSent({ dir, chatId, file, now = Date.now, log = () => {} }) {
  try {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || typeof chatId !== 'string' || !chatId || !IMAGE_EXT.test(String(file))) return false
    const stat = plainFile(file)
    if (!stat || stat.size < 1 || stat.size > MAX_BYTES) return false
    const bytes = fs.readFileSync(file)
    if (!sniff(bytes.subarray(0, 12))) return false
    const folder = path.join(dir, nameOf(chatId)), id = createHash('sha256').update(bytes).digest('hex').slice(0, 32)
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (!ownDir(dir) || !ownDir(folder)) return false
    const copy = path.join(folder, 's-' + id)
    if (!plainFile(copy)) writeOnce(copy, bytes)
    const list = path.join(folder, JOURNAL)
    // A full list becomes the old one; a copy neither list names any more goes with the list that dropped it.
    try {
      if (fs.statSync(list).size > JOURNAL_BYTES) {
        const kept = new Set([id])
        for (const line of fs.readFileSync(list, 'utf8').split('\n')) { try { const e = JSON.parse(line); if (SENT_ID.test(e?.id)) kept.add(e.id) } catch {} }
        fs.renameSync(list, path.join(folder, JOURNAL_OLD))
        for (const name of fs.readdirSync(folder)) if (/^s-[0-9a-f]{32}$/.test(name) && !kept.has(name.slice(2))) { try { fs.rmSync(path.join(folder, name), { force: true }) } catch {} }
      }
    } catch {}
    fs.appendFileSync(list, JSON.stringify({ ts: now(), id, name: path.basename(file).slice(0, 120) }) + '\n', { mode: 0o600 })
    return true
  } catch (error) { try { log(`Media · a sent image was not kept: ${error?.message || error}`) } catch {} return false }
}

function createMedia({ dir, inboxOf = () => null, readFeishu = null, canWrite = () => true, now = Date.now, log = () => {},
  cacheBytes = CACHE_BYTES, maxBytes = MAX_BYTES, fetchMs = FETCH_MS } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new TypeError('media needs an absolute directory')
  const folderOf = chatId => path.join(dir, nameOf(chatId))
  const writable = () => { try { return canWrite() === true } catch { return false } }
  const say = (what, error) => { try { log(`Media ${what}: ${error?.message || String(error)}`) } catch {} }
  const misses = new Map()        // cache file -> when it could not be had
  const fetching = new Map()      // cache file -> the promise of its fetch
  const queue = []                // fetches waiting for a place
  const rounds = new Map()        // chatId -> how many times its images were cleared or archived
  let active = 0, total = null    // fetched bytes kept, counted when first needed

  function missed(file) {
    const at = misses.get(file)
    if (at === undefined) return false
    if (now() - at < MISS_MS) return true
    misses.delete(file); return false
  }
  function miss(file) {
    misses.delete(file); misses.set(file, now())
    for (const key of misses.keys()) { if (misses.size <= MAX_MISSES) break; misses.delete(key) }
  }
  // Every fetched copy, oldest read first.
  function cachedFiles() {
    const all = []
    let folders = []
    try { folders = ownDir(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) : [] } catch { return all }
    for (const name of folders) {
      let files = []
      try { files = fs.readdirSync(path.join(dir, name)) } catch { continue }
      for (const f of files) {
        if (!f.startsWith('c-')) continue
        const file = path.join(dir, name, f), stat = plainFile(file)
        if (stat) all.push({ file, size: stat.size, at: stat.mtimeMs })
      }
    }
    return all.sort((a, b) => a.at - b.at)
  }
  function account(added) {
    if (total === null) total = cachedFiles().reduce((sum, f) => sum + f.size, 0)
    else total += added
    if (total <= cacheBytes) return
    // Over the cap: counted again from the disk (files may have gone by other
    // hands), then the least recently read go until a fifth is free.
    const all = cachedFiles()
    total = all.reduce((sum, f) => sum + f.size, 0)
    for (const f of all) {
      if (total <= cacheBytes * 0.8) break
      try { fs.rmSync(f.file, { force: true }); total -= f.size } catch (error) { say('a kept image could not be removed', error) }
    }
  }
  async function place(run) {
    // A place freed goes straight to the next waiting fetch; one told to stop
    // keeps its place until its request has wound down, while its caller has the answer already.
    if (active >= AT_ONCE) await new Promise(resolve => queue.push(resolve)); else active++
    const release = () => { const next = queue.shift(); if (next) next(); else active-- }
    let held = null
    try { return await run(h => { held = h }) } finally { if (held) held.then(release, release); else release() }
  }
  function fetchInto(file, chatId, message, key) {
    if (fetching.has(file)) return fetching.get(file)
    // Too many waiting already (a long scroll over a slow platform): this one is not queued, nor remembered as missing.
    if (queue.length >= MAX_WAITING) return Promise.resolve(null)
    const round = rounds.get(chatId) || 0
    const job = place(async hold => {
      const ctl = new AbortController()
      let timer, reading = null
      try {
        reading = Promise.resolve().then(() => readFeishu(chatId, message, key, { maxBytes, signal: ctl.signal }))
        const bytes = await Promise.race([reading,
          new Promise((_, reject) => { timer = setTimeout(() => { ctl.abort(); reject(new Error('timed out')) }, fetchMs) })])
        if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > maxBytes || !sniff(bytes.subarray(0, 12))) throw new Error('not an image')
        // Cleared or archived while it came: not written back.
        if (!writable() || (rounds.get(chatId) || 0) !== round) return null
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        if (!ownDir(dir) || !ownDir(path.dirname(file))) throw new Error('not a plain folder')
        writeOnce(file, bytes)
        account(bytes.length)
        return file
      } catch (error) {
        miss(file); say('an image could not be fetched', error)
        // Told to stop: its place is free once the request has wound down (a few seconds at most).
        if (ctl.signal.aborted && reading) {
          let wait
          hold(Promise.race([reading.catch(() => {}), new Promise(r => { wait = setTimeout(r, SETTLE_MS); wait.unref?.() })]).finally(() => clearTimeout(wait)))
        }
        return null
      } finally { clearTimeout(timer) }
    })
    fetching.set(file, job)
    job.finally(() => fetching.delete(file))
    return job
  }
  function served(file, { touch = false } = {}) {
    const stat = ownDir(path.dirname(file)) ? plainFile(file) : null
    if (!stat) return null
    const type = sniff(headOf(file))
    if (!type) return null
    // Read again: kept longer. At most once an hour a file, so a page read costs no write.
    if (touch && now() - stat.mtimeMs > TOUCH_MS && writable()) { try { const t = new Date(now()); fs.utimesSync(file, t, t) } catch {} }
    return { path: file, type, size: stat.size }
  }
  // An image by the reference the page was given, or null when it cannot be had.
  //   f:<message>:<key>  one a member sent in a Feishu group
  //   i:<name>           one a platform saved in its inbox folder on arrival (Slack)
  //   s:<id>             one the service sent
  // `again`: asked for once more by hand, so one that could not be had a moment ago is tried again.
  async function open(chatId, ref, { again = false } = {}) {
    if (typeof chatId !== 'string' || !chatId || typeof ref !== 'string') return null
    const [kind, a, b, ...rest] = ref.split(':')
    if (rest.length) return null
    if (kind === 'f' && TOKEN.test(a || '') && TOKEN.test(b || '')) {
      const file = path.join(folderOf(chatId), 'c-' + hash(a + '\n' + b))
      const hit = served(file, { touch: true })
      if (again) misses.delete(file)
      if (hit || missed(file) || typeof readFeishu !== 'function') return hit
      return await fetchInto(file, chatId, a, b) ? served(file) : null
    }
    if (kind === 'i' && b === undefined && INBOX_NAME.test(a || '')) {
      const inbox = inboxOf(chatId)
      return typeof inbox === 'string' && path.isAbsolute(inbox) ? served(path.join(inbox, a)) : null
    }
    if (kind === 's' && b === undefined && SENT_ID.test(a || '')) return served(path.join(folderOf(chatId), 's-' + a))
    return null
  }
  // The images the service sent in the conversation from `from` to `to`, oldest first.
  const lists = new Map() // folder -> { sig, entries }
  function sent(chatId, from = 0, to = Infinity) {
    const folder = folderOf(chatId), parts = [JOURNAL_OLD, JOURNAL].map(name => path.join(folder, name))
    const sig = parts.map(file => { try { const s = fs.statSync(file); return s.size + ':' + s.mtimeMs } catch { return '-' } }).join('|')
    let hit = lists.get(folder)
    if (!hit || hit.sig !== sig) {
      const entries = []
      for (const file of parts) {
        let text = ''
        try { text = fs.readFileSync(file, 'utf8') } catch { continue }
        for (const line of text.split('\n')) {
          if (!line) continue
          try { const e = JSON.parse(line); if (Number.isFinite(e?.ts) && SENT_ID.test(e?.id) && typeof e.name === 'string') entries.push({ ts: e.ts, id: e.id, name: e.name }) } catch {}
        }
      }
      hit = { sig, entries: entries.sort((x, y) => x.ts - y.ts).slice(-MAX_SENT) }
      lists.set(folder, hit)
      for (const key of lists.keys()) { if (lists.size <= 64) break; lists.delete(key) }
    }
    return hit.entries.filter(e => e.ts >= from && e.ts <= to)
  }
  function files(chatId) {
    const folder = folderOf(chatId)
    if (!ownDir(folder)) return []
    try { return fs.readdirSync(folder).filter(name => /^(c-|s-)[0-9a-f]{32}$/.test(name)).map(name => path.join(folder, name)) } catch { return [] }
  }
  function usage(chatId) {
    let count = 0, bytes = 0
    for (const file of files(chatId)) { const stat = plainFile(file); if (stat) { count++; bytes += stat.size } }
    return { count, bytes }
  }
  // Every image kept for the conversation, and its list of sent ones. Returns how many went.
  function clear(chatId) {
    if (!writable()) return 0
    rounds.set(chatId, (rounds.get(chatId) || 0) + 1)
    let count = 0
    for (const file of files(chatId)) {
      const stat = plainFile(file)
      try { fs.rmSync(file, { force: true }); count++; if (total !== null && path.basename(file).startsWith('c-')) total -= stat?.size || 0 } catch (error) { say('a kept image could not be removed', error) }
    }
    for (const name of [JOURNAL, JOURNAL_OLD]) { try { fs.rmSync(path.join(folderOf(chatId), name), { force: true }) } catch {} }
    lists.delete(folderOf(chatId))
    return count
  }
  // A removed conversation's folder, moved to `destDir` (the data directory's retired/) unchanged.
  function retire(chatId, destDir) {
    if (typeof chatId !== 'string' || !chatId || typeof destDir !== 'string' || !path.isAbsolute(destDir) || !writable()) return false
    const from = folderOf(chatId)
    rounds.set(chatId, (rounds.get(chatId) || 0) + 1)
    lists.delete(from); total = null
    try {
      if (!fs.lstatSync(from).isDirectory()) return true
    } catch { return true }
    try {
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '')
      fs.renameSync(from, path.join(destDir, `media-${nameOf(chatId)}-${stamp}`))
      return true
    } catch (error) { say('could not be archived', error); return false }
  }
  return { open, sent, usage, clear, retire, noteSent: (chatId, file) => noteSent({ dir, chatId, file, now, log }) }
}

module.exports = { createMedia, noteSent, sniff }
