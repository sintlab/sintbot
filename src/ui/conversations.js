'use strict'

// The console's conversation record: for each configured conversation, one
// append-only file of what was said in it and of each turn, read back a page
// at a time for the project conversation page. Like the activity record it is
// observational, never an execution or recovery authority: nothing here
// decides what is processed, a failed write is logged and reported, never
// thrown to the caller, and only the process holding the writer lock writes.
//
// Three kinds of line, each with `t`, `id` and `ts`:
//   in    a message that came in through a platform adapter (`id` is the
//         platform message id, `at` the platform's own time when it gave one)
//   out   a text the service sent (`tone` plain or note, `replyTo` the
//         message it answers when it names one)
//   turn  a closed turn as the activity record had it (`ts` is when it was
//         accepted), its messages, answer, error and counts
// Which lines are kept and how a page is drawn are the core's
// (conversation_step); this file stores and reads.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { clean } = require('./liveactivity')

const SAFE_NAME = /^[A-Za-z0-9_-]{1,128}$/
// The newest lines kept in memory per conversation: so many, and no more
// bytes than this (a turn line can hold a long answer).
const TAIL = 200, TAIL_BYTES = 1024 * 1024
const PAGE = 40, MAX_PAGE = 100
const CHUNK = 64 * 1024
// A longer line is not read back (no line this file writes comes near it).
const MAX_LINE_BYTES = 1024 * 1024
const MAX_ID = 256
const TONES = new Set(['plain', 'note'])
const KINDS = new Set(['in', 'out', 'turn'])

const isId = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID
const finite = value => Number.isFinite(value) ? value : null

// A closed activity row as a turn line: what the page shows of it, bounded
// and redacted already by the activity record.
function turnLine(row) {
  const messages = Array.isArray(row.messages) ? row.messages : []
  return { t: 'turn', id: row.id, ts: finite(row.ts), status: String(row.status || ''),
    startedAt: finite(row.startedAt), endedAt: finite(row.endedAt), ms: finite(row.ms),
    model: String(row.model || ''), runner: String(row.runner || ''), effort: String(row.effort || ''),
    project: String(row.project || ''),
    messages: messages.filter(m => m && typeof m === 'object').map(m => ({ id: String(m.id || ''),
      sourceMessageId: typeof m.sourceMessageId === 'string' ? m.sourceMessageId : null,
      sender: String(m.sender || ''), text: String(m.text || ''), state: String(m.state || '') })),
    reply: String(row.reply || ''), err: String(row.err || ''),
    tools: Array.isArray(row.tools) ? row.tools : [], milestones: Array.isArray(row.milestones) ? row.milestones : [],
    tokens: row.tokens && typeof row.tokens === 'object' ? row.tokens : null,
    subs: row.subs && typeof row.subs === 'object' ? row.subs : null, truncated: row.truncated === true,
    // The subagents it started (src/ui/liveactivity.js): kept with the turn.
    subagents: Array.isArray(row.subagents) ? row.subagents.filter(a => a && typeof a === 'object').slice(0, 50) : [] }
}

// A line read back: one of the three kinds with its identity and time.
function readable(line) {
  if (!line || typeof line !== 'object' || !KINDS.has(line.t) || !isId(line.id) || !Number.isFinite(line.ts)) return false
  if (line.t === 'turn') return Array.isArray(line.messages)
  if (line.t === 'out' && !TONES.has(line.tone)) return false
  return typeof line.text === 'string'
}

function createConversations({ dir, now = Date.now, log = () => {}, canWrite = () => true, onAppend = null } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || typeof now !== 'function' ||
      typeof log !== 'function' || typeof canWrite !== 'function') {
    throw new TypeError('conversation record needs an absolute directory and explicit hooks')
  }
  // chatId -> { size, lines: [{ offset, bytes, line }], bytes, keys, complete, separator }:
  // the newest lines of the file, where each starts and how long it is;
  // `complete` when they are every readable line of it; `separator` when the
  // file ends inside a line (a write cut short), which the next append ends
  // first. Repeats are recognised among these lines only.
  const tails = new Map()
  // chatId -> { turns, through }: the id of every turn line in the file, and
  // the time of the last line imported from a local transcript (a turn
  // accepted by then is already there as its lines; null when nothing was
  // imported). Read from the whole file once, when a turn is first offered:
  // the newest lines alone do not tell a turn handed over again after a
  // crash from a new one.
  const known = new Map()
  let storageError = false

  const nameOf = chatId => SAFE_NAME.test(chatId) ? chatId : createHash('sha256').update(chatId).digest('hex')
  const fileOf = chatId => path.join(dir, `${nameOf(chatId)}.jsonl`)
  const keyOf = line => `${line.t}:${line.id}`
  const writable = () => { try { return canWrite() === true } catch { return false } }
  function failed(what, error) {
    storageError = true
    try { log(`Conversation record ${what}: ${error?.message || String(error)}`) } catch {}
  }
  // The file's state, null when there is none; anything but a regular file
  // this account owns is refused.
  function ownedStat(file) {
    let stat
    try { stat = fs.lstatSync(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    if (!stat.isFile() || stat.isSymbolicLink() ||
        typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new Error('conversation record is not an owned regular file')
    }
    return stat
  }

  // Up to `want` readable lines that end at or before byte `end`, read from
  // there towards the start in chunks, oldest first. `next` is where an
  // earlier page would end: the offset of the oldest line returned, 0 when
  // the start of the file was reached.
  function readBack(file, end, want) {
    const out = []
    if (end <= 0) return { lines: out, next: 0 }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    try {
      let pos = end, carry = Buffer.alloc(0), skipping = false, full = false
      const take = (offset, bytes) => {
        if (bytes.length === 0 || bytes.length > MAX_LINE_BYTES) return
        let line
        // A line cut short by a crash, or otherwise unreadable, is skipped.
        try { line = JSON.parse(bytes.toString('utf8')) } catch { return }
        if (readable(line)) out.push({ offset, bytes: bytes.length + 1, line })
      }
      while (pos > 0 && !full) {
        const size = Math.min(CHUNK, pos)
        pos -= size
        const chunk = Buffer.alloc(size)
        let read = 0
        while (read < size) {
          const n = fs.readSync(fd, chunk, read, size - read, pos + read)
          if (n <= 0) throw new Error('conversation record ended early')
          read += n
        }
        const data = skipping ? chunk : Buffer.concat([chunk, carry])
        let stop = data.length
        for (let i = data.length - 1; i >= 0; i--) {
          if (data[i] !== 0x0a) continue
          if (skipping) skipping = false
          else take(pos + i + 1, data.subarray(i + 1, stop))
          stop = i
          if (out.length >= want) { full = true; break }
        }
        if (full) break
        carry = skipping ? Buffer.alloc(0) : data.subarray(0, stop)
        // A line longer than any written here: skip it to its start.
        if (carry.length > MAX_LINE_BYTES) { skipping = true; carry = Buffer.alloc(0) }
      }
      if (!full && pos === 0 && !skipping && carry.length) take(0, carry)
      out.reverse()
      return { lines: out, next: full && out.length ? out[0].offset : 0 }
    } finally { fs.closeSync(fd) }
  }

  function lastByteIsNewline(file, size) {
    if (size <= 0) return true
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    try {
      const byte = Buffer.alloc(1)
      fs.readSync(fd, byte, 0, 1, size - 1)
      return byte[0] === 0x0a
    } finally { fs.closeSync(fd) }
  }

  // Drops the oldest kept lines beyond the memory bounds.
  function bound(entry) {
    while (entry.lines.length > TAIL || entry.lines.length > 1 && entry.bytes > TAIL_BYTES) {
      const dropped = entry.lines.shift()
      entry.bytes -= dropped.bytes
      entry.keys.delete(keyOf(dropped.line))
      entry.complete = false
    }
  }
  function tail(chatId) {
    const hit = tails.get(chatId)
    if (hit) return hit
    const file = fileOf(chatId)
    const stat = ownedStat(file)
    const entry = { size: 0, lines: [], bytes: 0, keys: new Set(), complete: true, separator: false }
    if (stat && stat.size > 0) {
      const { lines, next } = readBack(file, stat.size, TAIL)
      Object.assign(entry, { size: stat.size, lines, complete: next === 0,
        separator: !lastByteIsNewline(file, stat.size) })
      for (const item of lines) { entry.bytes += item.bytes; entry.keys.add(keyOf(item.line)) }
      bound(entry)
    }
    tails.set(chatId, entry)
    return entry
  }

  // Every turn id in a conversation's file and its import mark, read in
  // pieces. Only a whole line counts: one cut short by a failed write (no
  // line end, or not the JSON it began as) was never kept, and its turn is
  // written again when it is offered.
  const LONGEST = 4 * 1024 * 1024
  function knownOf(chatId) {
    const hit = known.get(chatId)
    if (hit) return hit
    const entry = { turns: new Set(), through: null }
    const file = fileOf(chatId)
    const stat = ownedStat(file)
    if (stat && stat.size > 0) {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
      try {
        const chunk = Buffer.alloc(1024 * 1024)
        // Pieces are read byte for byte (a piece may end inside a character);
        // a line of interest is put back together before it is parsed.
        let rest = '', at = 0
        const look = line => {
          const turn = line.startsWith('{"t":"turn"')
          if (!turn && !line.startsWith('{"t":"mark"') || !line.endsWith('}')) return
          let value
          try { value = JSON.parse(Buffer.from(line, 'latin1').toString('utf8')) } catch { return }
          if (turn) { if (isId(value?.id)) entry.turns.add(value.id) }
          else if (Number.isFinite(value?.through)) entry.through = value.through
        }
        for (;;) {
          const n = fs.readSync(fd, chunk, 0, chunk.length, at)
          if (n <= 0) break
          at += n
          const lines = (rest + chunk.toString('latin1', 0, n)).split('\n')
          rest = lines.pop()
          // A line longer than any this record writes is not one of its lines.
          if (rest.length > LONGEST) rest = rest.slice(0, 1)
          for (const line of lines) look(line)
        }
        // What follows the last line end is a write cut short: not looked at.
      } finally { fs.closeSync(fd) }
    }
    known.set(chatId, entry)
    return entry
  }

  // Appends lines to one conversation's file, leaving out any whose kind and
  // id are among the newest kept. True when they are on disk (or were there).
  function append(chatId, lines) {
    if (!writable()) return false
    let entry
    try {
      entry = tail(chatId)
      const file = fileOf(chatId)
      // Changed outside this record (or a write cut short): read it again.
      if ((ownedStat(file)?.size || 0) !== entry.size) { tails.delete(chatId); entry = tail(chatId) }
      const fresh = lines.filter(line => !entry.keys.has(keyOf(line)))
      if (!fresh.length) return true
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
        (fs.constants.O_NOFOLLOW || 0), 0o600)
      const placed = []
      try {
        const stat = fs.fstatSync(fd)
        if (!stat.isFile() || typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
          throw new Error('conversation record is not an owned regular file')
        }
        let offset = stat.size, text = entry.separator ? '\n' : ''
        if (entry.separator) offset += 1
        for (const line of fresh) {
          const json = JSON.stringify(line) + '\n'
          const bytes = Buffer.byteLength(json)
          placed.push({ offset, bytes, line })
          offset += bytes
          text += json
        }
        const bytes = Buffer.from(text)
        let written = 0
        while (written < bytes.length) {
          const n = fs.writeSync(fd, bytes, written, bytes.length - written)
          if (n <= 0) throw new Error('conversation record write made no progress')
          written += n
        }
        entry.size = stat.size + bytes.length
        entry.separator = false
      } catch (error) {
        // What reached the disk is read again before the next write.
        tails.delete(chatId)
        throw error
      } finally { fs.closeSync(fd) }
      for (const item of placed) {
        entry.lines.push(item)
        entry.bytes += item.bytes
        entry.keys.add(keyOf(item.line))
      }
      bound(entry)
      storageError = false
      if (typeof onAppend === 'function') {
        for (const { line } of placed) {
          try { onAppend({ chatId, t: line.t, id: line.id }) } catch {}
        }
      }
      return true
    } catch (error) {
      failed('could not be written', error)
      return false
    }
  }

  // A line that passed through a platform adapter, as the core's keep step
  // said to keep it: { t: 'in', id, at?, sender, text } or
  // { t: 'out', id, tone, text, replyTo? }.
  function record(chatId, line) {
    if (typeof chatId !== 'string' || !chatId || !line || !isId(line.id) || typeof line.text !== 'string') return false
    if (line.t === 'in') {
      return append(chatId, [{ t: 'in', id: line.id, ts: now(), ...(Number.isFinite(line.at) ? { at: line.at } : {}),
        sender: clean(line.sender, 120), text: clean(line.text) }])
    }
    if (line.t === 'out' && TONES.has(line.tone)) {
      return append(chatId, [{ t: 'out', id: line.id, ts: now(), tone: line.tone, text: clean(line.text),
        ...(isId(line.replyTo) ? { replyTo: line.replyTo } : {}) }])
    }
    return false
  }

  // A closed turn from the activity record. True when it is kept, already
  // was, or is from before an imported local transcript (its question and
  // answer are there as lines).
  function turn(row) {
    if (!row || typeof row !== 'object' || typeof row.chatId !== 'string' || !row.chatId || !isId(row.id)) return false
    let entry
    try { entry = knownOf(row.chatId) } catch (error) { failed('could not be read', error); return false }
    if (entry.through !== null && Number(row.ts) <= entry.through) return true
    if (entry.turns.has(row.id)) return true
    if (!append(row.chatId, [turnLine(row)])) return false
    entry.turns.add(row.id)
    return true
  }

  // The newest `limit` lines (at most 100) in file order, or those before
  // `before`, the cursor an earlier page returned (a byte offset). `before`
  // in the result is the cursor for the page before this one, null when there
  // is none. The newest lines come from memory; earlier ones are read from
  // the end of the file towards its start, never the whole file at once.
  function page(chatId, { before = null, limit = PAGE } = {}) {
    const count = Math.max(1, Math.min(MAX_PAGE, Math.floor(Number(limit)) || PAGE))
    const empty = { lines: [], offsets: [], before: null }
    if (typeof chatId !== 'string' || !chatId) return empty
    let end
    try {
      const entry = tail(chatId)
      end = entry.size
      if (before !== null && before !== undefined && before !== '') {
        if (!/^\d{1,15}$/.test(String(before))) return empty
        end = Math.min(Number(before), entry.size)
      }
      const cached = entry.lines.filter(item => item.offset < end)
      let found
      if (cached.length >= count || entry.complete) {
        const lines = cached.slice(-count)
        // Earlier lines remain when memory holds more before these, or when
        // it does not reach back to the start of the file.
        const more = cached.length > count || !entry.complete
        found = { lines, next: more && lines.length ? lines[0].offset : 0 }
      } else found = readBack(fileOf(chatId), end, count)
      return { lines: found.lines.map(item => item.line), offsets: found.lines.map(item => item.offset),
        before: found.next > 0 ? String(found.next) : null }
    } catch (error) {
      failed('could not be read', error)
      return empty
    }
  }

  // A local conversation's transcript, imported once into a record that did
  // not exist before: typed lines as `in`, answers and notices as `out`, at
  // their own times. Turns accepted by the last of those lines are not added
  // again. Returns how many lines were imported.
  function importLocal(chatId, items) {
    if (typeof chatId !== 'string' || !chatId || !Array.isArray(items) || !writable()) return 0
    try {
      const file = fileOf(chatId)
      if (ownedStat(file)) return 0
      const lines = []
      let last = null
      for (const item of items) {
        if (!item || !isId(item.id) || !Number.isSafeInteger(item.ts) || typeof item.text !== 'string') continue
        if (item.role === 'user') {
          lines.push({ t: 'in', id: item.id, ts: item.ts, sender: clean(item.sender, 120), text: clean(item.text) })
        } else if (item.role === 'assistant' || item.role === 'notice') {
          lines.push({ t: 'out', id: item.id, ts: item.ts, tone: 'plain', text: clean(item.text),
            ...(isId(item.replyTo) ? { replyTo: item.replyTo } : {}) })
        } else continue
        last = last === null ? item.ts : Math.max(last, item.ts)
      }
      if (!lines.length) return 0
      // The file begins with a mark saying up to when the transcript was
      // taken in: a turn accepted by then is never added, on this run or a
      // later one. Set before writing: should the write fail, no turn of this
      // conversation is recorded either, and the next start imports again.
      known.set(chatId, { turns: new Set(), through: last })
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const tmp = `${file}.import`
      fs.rmSync(tmp, { force: true })
      const mark = { t: 'mark', id: 'import', ts: last, through: last }
      fs.writeFileSync(tmp, [mark, ...lines].map(line => JSON.stringify(line) + '\n').join(''), { mode: 0o600, flag: 'wx' })
      fs.renameSync(tmp, file)
      tails.delete(chatId)
      return lines.length
    } catch (error) {
      failed('could not import a local conversation', error)
      return 0
    }
  }

  // A removed conversation's record, moved to `destDir` (the data
  // directory's retired/) unchanged. True when it is there or there was none.
  function retire(chatId, destDir) {
    if (typeof chatId !== 'string' || !chatId || typeof destDir !== 'string' || !path.isAbsolute(destDir) || !writable()) return false
    tails.delete(chatId)
    known.delete(chatId)
    try {
      const file = fileOf(chatId)
      if (!ownedStat(file)) return true
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '')
      fs.renameSync(file, path.join(destDir, `conversation-${nameOf(chatId)}-${stamp}.jsonl`))
      return true
    } catch (error) {
      failed('could not be archived', error)
      return false
    }
  }

  return { record, turn, page, importLocal, retire, status: () => ({ storageError }) }
}

module.exports = { createConversations, turnLine }
