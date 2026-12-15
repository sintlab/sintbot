'use strict'
// Slack: the progress messages a service process has open, kept in a small
// file, so the next start can take down the ones a force-kill left behind.
// Their turn ended without a close, so they would keep saying it runs
// ("◐ 30 s · running a command") under a conversation that has moved on.
//
// A message is written down when it is posted and crossed out when it is
// closed (deleted, or rewritten with how the turn ended). At start, the
// messages an earlier process left open are deleted, as a stopped turn's
// are, except one whose final rewrite was already sent (only forgotten); what the conversation is told about that turn is the held reply and
// the leftover note (src/slackleftover.js). Display only: one attempt per
// message, then it is forgotten; a file that cannot be read or written
// changes nothing else, and no journal or receipt is touched.
const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const { atomicWriteJSON } = require('./core/store')

const FILE = 'slack-progress.json'
const CHANNEL = /^[CDG][A-Z0-9]{2,39}$/
const TS = /^\d{1,12}\.\d{1,9}$/
// This process: entries with another run id were left by an earlier one.
const RUN = randomUUID()

function createProgressLedger(file, { run = RUN, now = Date.now } = {}) {
  if (typeof file !== 'string' || !file) return null
  const read = () => {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (data?.version === 1 && data.open && typeof data.open === 'object' && !Array.isArray(data.open)) return data.open
    } catch {}
    return {}
  }
  const write = (open) => { try { atomicWriteJSON(file, { version: 1, open }, { mode: 0o600 }) } catch {} }
  const key = (channel, ts) => `${channel}:${ts}`
  const valid = (channel, ts) => typeof channel === 'string' && CHANNEL.test(channel) && typeof ts === 'string' && TS.test(ts)
  return {
    opened(channel, ts) {
      if (!valid(channel, ts)) return
      const open = read(); open[key(channel, ts)] = { run, at: now() }; write(open)
    },
    // About to be rewritten with how the turn ended. Slack may apply that
    // rewrite with its answer lost on the way back; the next start then must
    // not delete what may already be the final message, so it only forgets it.
    finishing(channel, ts) {
      const open = read(); const k = key(channel, ts)
      if (Object.prototype.hasOwnProperty.call(open, k) && open[k]) { open[k] = { ...open[k], final: true }; write(open) }
    },
    closed(channel, ts) {
      const open = read(); const k = key(channel, ts)
      if (Object.prototype.hasOwnProperty.call(open, k)) { delete open[k]; write(open) }
    },
    // The messages an earlier process left open.
    leftover() {
      return Object.entries(read()).filter(([, entry]) => entry?.run !== run).map(([k, entry]) => {
        const at = k.indexOf(':')
        return { channel: k.slice(0, at), ts: k.slice(at + 1), final: entry?.final === true }
      }).filter(({ channel, ts }) => valid(channel, ts))
    },
  }
}

// Delete what an earlier process left open, one attempt each, then forget it.
async function clearLeftoverProgress({ ledger, deleteMessage, log = () => {} } = {}) {
  const done = { deleted: 0, failed: 0, kept: 0 }
  if (!ledger || typeof deleteMessage !== 'function') return done
  for (const { channel, ts, final } of ledger.leftover()) {
    // Its final rewrite was sent: it may already show how the turn ended.
    if (final) { ledger.closed(channel, ts); done.kept++; continue }
    let ok = false
    try { ok = await deleteMessage(channel, ts) === true } catch {}
    ledger.closed(channel, ts)
    if (ok) done.deleted++
    else done.failed++
  }
  if (done.deleted || done.failed || done.kept) {
    try { log(`Slack progress left by an earlier run: ${done.deleted} deleted${done.failed ? `, ${done.failed} not deleted (not tried again)` : ''}`
      + `${done.kept ? `, ${done.kept} left as they are (their final update was sent)` : ''}`) } catch {}
  }
  return done
}

module.exports = { createProgressLedger, clearLeftoverProgress, FILE }
