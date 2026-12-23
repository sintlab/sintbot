'use strict'

// Files given with a message from the console: a screenshot pasted in, an
// image or a file dropped on the page or picked. Each project has a folder
// under the data directory (never inside the project's own folder), holding
// the files under random names and an append-only index of what they are:
//   file  one received: its id, the name it had, type, size, time
//   sent  it went with a message (from then on it is kept until cleared)
//   unsent  the message it was to go with was refused: staged again
//   gone  it was taken away (cleared by hand, or never sent within a day)
// The files are read by the model through the paths a message lists, and
// shown on the console page by id; nothing here reads a path it is given.
// Only the process holding the writer lock writes.
const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomBytes } = require('node:crypto')

const SAFE_NAME = /^[A-Za-z0-9_-]{1,128}$/
const ID = /^[0-9a-f]{32}$/
const MAX_BYTES = 25 * 1024 * 1024
const MAX_FILES = 9
const STAGED_MS = 24 * 60 * 60 * 1000
// About 270 thousand files with a message before an index is too large to read.
const MAX_INDEX_BYTES = 64 * 1024 * 1024
// Images a browser may show in place; every other type is handed over as a download.
const SHOWN = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

class UploadError extends Error {
  constructor(reason, message) { super(message || reason); this.reason = reason }
}

// The name a file is shown with: no folders, no control characters, bounded.
function cleanName(name) {
  const base = String(name ?? '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, '').trim()
  const chars = Array.from(base)
  return (chars.length > 120 ? chars.slice(0, 120).join('') : base) || 'file'
}
function cleanType(type) {
  const value = String(type ?? '').split(';')[0].trim().toLowerCase()
  return /^[a-z]+\/[a-z0-9][a-z0-9.+-]{0,80}$/.test(value) ? value : 'application/octet-stream'
}
const EXT_OF = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'application/pdf': 'pdf', 'text/plain': 'txt' }
// The extension the stored file keeps, so the model can tell what it is from the path.
function extOf(name, type) {
  const own = /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1]?.toLowerCase()
  return own || EXT_OF[type] || 'bin'
}

function createUploads({ dir, now = Date.now, log = () => {}, canWrite = () => true, maxBytes = MAX_BYTES, stagedMs = STAGED_MS, maxIndexBytes = MAX_INDEX_BYTES } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || typeof now !== 'function' || typeof log !== 'function' || typeof canWrite !== 'function') {
    throw new TypeError('uploads need an absolute directory and explicit hooks')
  }
  // folder name -> Map(id -> { id, name, type, size, ts, file, sent, gone }),
  // by the folder's name so a conversation and its folder (looked at by the
  // sweep, which knows only folders) share one. An index that could not be
  // read is not kept and is marked `unread`: nothing is taken away by it.
  const indexes = new Map()
  const nameOf = chatId => SAFE_NAME.test(chatId) ? chatId : createHash('sha256').update(chatId).digest('hex')
  const folderOf = chatId => path.join(dir, nameOf(chatId))
  const writable = () => { try { return canWrite() === true } catch { return false } }
  const say = (what, error) => { try { log(`Uploads ${what}: ${error?.message || String(error)}`) } catch {} }

  // A folder or file here that is not this account's own plain one is refused.
  function owned(file, kind) {
    let stat
    try { stat = fs.lstatSync(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    if (stat.isSymbolicLink() || (kind === 'dir' ? !stat.isDirectory() : !stat.isFile()) ||
        typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error('not an owned ' + (kind === 'dir' ? 'folder' : 'file'))
    return stat
  }
  function indexOf(chatId) {
    const key = nameOf(chatId)
    let index = indexes.get(key)
    if (index) return index
    index = new Map()
    const file = path.join(folderOf(chatId), 'index.jsonl')
    try {
      const stat = owned(folderOf(chatId), 'dir') && owned(file, 'file')
      if (stat && stat.size > maxIndexBytes) throw new Error('index larger than ' + maxIndexBytes + ' bytes')
      if (stat) {
        for (const text of fs.readFileSync(file, 'utf8').split('\n')) {
          let line; try { line = JSON.parse(text) } catch { continue }
          if (!line || !ID.test(line.id)) continue
          if (line.t === 'file' && typeof line.file === 'string' && /^[0-9a-f]{32}\.[a-z0-9]{1,10}$/.test(line.file)) {
            index.set(line.id, { id: line.id, name: cleanName(line.name), type: cleanType(line.type), size: Number(line.size) || 0, ts: Number(line.ts) || 0, file: line.file, sent: 0, gone: false })
          } else if (index.has(line.id)) {
            if (line.t === 'sent') index.get(line.id).sent = Number(line.ts) || 1
            else if (line.t === 'unsent') index.get(line.id).sent = 0
            else if (line.t === 'gone') index.get(line.id).gone = true
          }
        }
      }
    } catch (error) { say('index could not be read', error); index.unread = true; return index }
    indexes.set(key, index)
    return index
  }
  // Lines added to the index, written through to the end. When the file ends
  // inside a line (an earlier write cut short), that line is ended first, so
  // the half line is skipped when read and the new ones are not glued to it.
  function note(chatId, lines) {
    const folder = folderOf(chatId), file = path.join(folder, 'index.jsonl')
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 }); owned(folder, 'dir')
    const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0), 0o600)
    try {
      const size = fs.fstatSync(fd).size, last = Buffer.alloc(1)
      const ended = size === 0 || (fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 0x0a)
      const bytes = Buffer.from((ended ? '' : '\n') + lines.map(line => JSON.stringify(line) + '\n').join(''))
      let at = 0
      while (at < bytes.length) at += fs.writeSync(fd, bytes, at, bytes.length - at)
    } finally { fs.closeSync(fd) }
  }
  const view = entry => ({ id: entry.id, name: entry.name, type: entry.type, size: entry.size, ts: entry.ts, shown: SHOWN.has(entry.type) })

  // One file from a request body (a readable stream), at most `maxBytes`.
  // Resolves with what it is; rejects with an UploadError whose reason the
  // console words (too-large, empty, store-failed, not-serving).
  async function receive(chatId, stream, { name, type, length } = {}) {
    if (!writable()) throw new UploadError('not-serving')
    if (Number(length) > maxBytes) throw new UploadError('too-large')
    // Not into a conversation whose index cannot be read: the file would be seen by nothing.
    if (indexOf(chatId).unread) throw new UploadError('store-failed')
    sweep(chatId)
    const id = randomBytes(16).toString('hex'), shownName = cleanName(name), shownType = cleanType(type)
    const stored = `${id}.${extOf(shownName, shownType)}`, folder = folderOf(chatId)
    const tmp = path.join(folder, `.${id}.part`)
    let fd = null, size = 0, kept = null
    try {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 }); owned(folder, 'dir')
      fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600)
      for await (const chunk of stream) {
        size += chunk.length
        if (size > maxBytes) throw new UploadError('too-large')
        let at = 0
        while (at < chunk.length) at += fs.writeSync(fd, chunk, at, chunk.length - at)
      }
      fs.closeSync(fd); fd = null
      if (!size) throw new UploadError('empty')
      if (!writable()) throw new UploadError('not-serving')
      fs.renameSync(tmp, path.join(folder, stored)); kept = path.join(folder, stored)
      const entry = { id, name: shownName, type: shownType, size, ts: now(), file: stored, sent: 0, gone: false }
      note(chatId, [{ t: 'file', id, name: shownName, type: shownType, size, ts: entry.ts, file: stored }])
      indexOf(chatId).set(id, entry)
      return view(entry)
    } catch (error) {
      if (fd !== null) { try { fs.closeSync(fd) } catch {} }
      try { fs.rmSync(tmp, { force: true }) } catch {}
      // A file stored but not in the index would be seen by nothing: taken away.
      if (kept) { try { fs.rmSync(kept, { force: true }) } catch {} }
      if (error instanceof UploadError) throw error
      say('a file could not be stored', error)
      throw new UploadError('store-failed')
    }
  }

  // The files a message is about to carry, by id: each must be here, of this
  // conversation and not taken away. Returns what the message lists of them.
  function pick(chatId, ids) {
    if (!Array.isArray(ids) || ids.length > MAX_FILES || new Set(ids).size !== ids.length) throw new UploadError('files')
    const index = indexOf(chatId)
    return ids.map(id => {
      const entry = typeof id === 'string' && ID.test(id) ? index.get(id) : null
      if (!entry || entry.gone) throw new UploadError('files-gone')
      return { ...view(entry), path: path.join(folderOf(chatId), entry.file) }
    })
  }
  // They went with a message: kept from now on. Returns the ids this call
  // marked (not those an earlier message had), the ones to give back when
  // this message is refused.
  function sent(chatId, ids) {
    const index = indexOf(chatId), at = now(), lines = []
    for (const id of ids) { const entry = index.get(id); if (entry && !entry.sent) { entry.sent = at; lines.push({ t: 'sent', id, ts: at }) } }
    const marked = lines.map(line => line.id)
    if (!lines.length || !writable()) return marked
    try { note(chatId, lines) } catch (error) { say('could not note a sent file', error) }
    return marked
  }
  // The message they went with was taken, or may have been: kept, and never
  // given back by a refused message that named them too.
  function went(chatId, ids) {
    const index = indexOf(chatId)
    sent(chatId, ids)
    for (const id of ids) { const entry = index.get(id); if (entry) entry.went = true }
  }
  // The message they were to go with was refused: they are staged again, and
  // go a day after they came unless another message takes them.
  function unsent(chatId, ids) {
    const index = indexOf(chatId), at = now(), lines = []
    for (const id of ids) { const entry = index.get(id); if (entry && entry.sent && !entry.went) { entry.sent = 0; lines.push({ t: 'unsent', id, ts: at }) } }
    if (!lines.length || !writable()) return
    try { note(chatId, lines) } catch (error) { say('could not note an unsent file', error) }
  }
  // One file to show or hand over, by id: null when there is none.
  function get(chatId, id) {
    if (typeof id !== 'string' || !ID.test(id)) return null
    const entry = indexOf(chatId).get(id)
    if (!entry || entry.gone) return null
    const file = path.join(folderOf(chatId), entry.file)
    try { if (!owned(file, 'file')) return null } catch { return null }
    return { ...view(entry), path: file }
  }
  // What the files a message names are, for the page: removed ones say so.
  function describe(chatId, ids) {
    const index = indexOf(chatId)
    return ids.map(id => { const entry = index.get(id); return entry ? { ...view(entry), gone: entry.gone } : { id, name: '', type: '', size: 0, shown: false, gone: true } })
  }
  function usage(chatId) {
    let count = 0, bytes = 0
    for (const entry of indexOf(chatId).values()) if (!entry.gone) { count++; bytes += entry.size }
    return { count, bytes }
  }
  function remove(chatId, entries) {
    const folder = folderOf(chatId), at = now(), lines = []
    for (const entry of entries) {
      try { fs.rmSync(path.join(folder, entry.file), { force: true }) } catch (error) { say('a file could not be removed', error); continue }
      entry.gone = true; lines.push({ t: 'gone', id: entry.id, ts: at })
    }
    if (lines.length) { try { note(chatId, lines) } catch (error) { say('could not note a removed file', error) } }
    return lines.length
  }
  // Every file of the conversation, sent or not. Returns how many went.
  function clear(chatId) {
    if (!writable()) throw new UploadError('not-serving')
    return remove(chatId, [...indexOf(chatId).values()].filter(entry => !entry.gone))
  }
  // Files never sent with a message, a day after they came. With no
  // conversation named, every conversation that has a folder.
  function sweep(chatId = null) {
    if (!writable()) return 0
    let chats = [chatId]
    if (chatId === null) {
      try { chats = fs.readdirSync(dir).filter(name => SAFE_NAME.test(name)) } catch { return 0 }
    }
    let count = 0
    for (const id of chats) {
      const stale = [...indexOf(id).values()].filter(entry => !entry.gone && !entry.sent && now() - entry.ts > stagedMs)
      if (stale.length) count += remove(id, stale)
      // Parts of uploads cut short, and files stored but never put in the
      // index (the service stopped between the two): a day old, taken away.
      try {
        const index = indexOf(id)
        for (const name of fs.readdirSync(folderOf(id))) {
          const part = /^\.[0-9a-f]{32}\.part$/.test(name), whole = /^([0-9a-f]{32})\.[a-z0-9]{1,10}$/.exec(name)
          if (!part && !(whole && !index.unread && !index.has(whole[1]))) continue
          const file = path.join(folderOf(id), name), stat = fs.lstatSync(file)
          if (stat.isFile() && now() - stat.mtimeMs > stagedMs) fs.rmSync(file, { force: true })
        }
      } catch {}
    }
    return count
  }
  // The folder a turn may read, when the conversation has one. With `make`
  // (a turn starting) it is made when missing, so a file given while the
  // turn runs, the conversation's first, is in a folder the turn can read.
  function folder(chatId, { make = false } = {}) {
    const value = folderOf(chatId)
    try {
      if (make && writable()) { fs.mkdirSync(value, { recursive: true, mode: 0o700 }) }
      return owned(value, 'dir') ? value : null
    } catch { return null }
  }
  // A removed conversation's folder, moved to `destDir` (the data directory's retired/) unchanged.
  function retire(chatId, destDir) {
    if (typeof chatId !== 'string' || !chatId || typeof destDir !== 'string' || !path.isAbsolute(destDir) || !writable()) return false
    indexes.delete(nameOf(chatId))
    try {
      const from = folderOf(chatId)
      if (!owned(from, 'dir')) return true
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '')
      fs.renameSync(from, path.join(destDir, `uploads-${nameOf(chatId)}-${stamp}`))
      return true
    } catch (error) { say('could not be archived', error); return false }
  }
  return { receive, pick, sent, went, unsent, get, describe, usage, clear, sweep, folder, retire, limits: { bytes: maxBytes, files: MAX_FILES } }
}

module.exports = { createUploads, UploadError, SHOWN }
