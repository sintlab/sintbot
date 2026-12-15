'use strict'
// Slack: the progress message of a running turn (contract I1, 2026-11-22),
// drawn like the reply card on Feishu (2026-12-01).
//
// One message where the answer will appear (a channel answer's thread, or
// the direct message itself): the turn's finished steps as "▸ " lines, the
// line naming follow-ups that joined it, and under them, in small grey type
// (a context block), the same lines the card shows while it runs: how long
// and what it is doing, then who is working. The engine decides when to open
// it, what every line says and when to close; this module only draws them
// and keeps the Web API calls polite:
//   - one call at a time per message; while one is in flight only the newest
//     frame waits, older ones are dropped (each frame is the whole state);
//   - an update is one attempt (no retry); a 429 drops that frame and every
//     progress message holds off for the Retry-After (the limit is the app's);
//   - a workspace that refuses the context block (`invalid_blocks`, unsupported
//     type) gets every line in one section instead, remembered for the
//     process; other refused content falls back for that message only;
//   - closing as 'done' (the answer is out), 'silent' or 'stopped' deletes the
//     message, as does a close with nothing to show (a stopped turn's card is
//     recalled on Feishu too; the stop reply says it stopped); 'failed'
//     rewrites it once with its steps and how the turn ended (a 429 there is
//     waited out once).
// Display only: nothing here is awaited for delivery, an error never reaches
// the turn, and each message logs at most one line about itself.
//
// Every block carries a `sint_progress_<n>` block id (a new one on each
// update), so the message is recognisable when read back from Slack, also
// after a restart: thread context never counts it as the bot's reply.
const { textsFor } = require('./core/turnprogress')

// The finished steps kept on the message (the latest ones): a section holds
// 3000 characters, and this many clipped lines stay well inside it.
const STEPS_KEPT = 12
const LINE_MAX = 150
// The grey lines (the pulse, who is working, how it ended) as one context text.
const STATUS_MAX = 2900
const BLOCK_PREFIX = 'sint_progress_'
const OUTCOMES = new Set(['done', 'stopped', 'failed', 'silent'])
const DELETED = new Set(['done', 'silent', 'stopped'])
const BLOCK_ERRORS = new Set(['invalid_blocks', 'invalid_blocks_format'])
// The message is gone or cannot be written any more: stop touching it.
const GONE = new Set(['message_not_found', 'cant_update_message', 'edit_window_closed', 'channel_not_found',
  'not_in_channel', 'is_archived', 'msg_too_long', 'msg_blocks_too_long', 'too_many_attachments'])

// For the whole process: whether this workspace renders context blocks, and
// until when every progress message waits after a 429.
const processState = { fallback: false, quietUntil: 0, fallbackLogged: false }

const clip = (value, max) => {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}
// A grey line keeps its lead: the rows of who is working indent with an
// ideographic space under a last branch, as the card draws them.
const row = (value, max) => {
  const text = String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').replace(/^ +| +$/g, '')
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}
// Slack reads `&`, `<` and `>` as markup in mrkdwn and in the top-level text.
const escapeText = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const lines = (value) => (Array.isArray(value) ? value : [value]).filter((item) => typeof item === 'string')

// The engine's frame as Slack will show it: the latest finished steps, the
// joined line, and the grey lines (the pulse and who is working while it
// runs; how it ended at the close). A running frame with nothing to show
// says it is working, in the card's words.
function normalizeFrame(frame, { lang = 'en', closing = false } = {}) {
  const f = frame && typeof frame === 'object' ? frame : {}
  const steps = lines(f.steps).map((step) => clip(step, LINE_MAX)).filter(Boolean).slice(-STEPS_KEPT)
  const joined = clip(typeof f.joined === 'string' ? f.joined : '', 2 * LINE_MAX)
  const status = [...lines(f.pulse), ...lines(f.agents), ...lines(f.ending)]
    .map((line) => row(line, 2 * LINE_MAX)).filter((line) => line.trim())
  if (!closing && !steps.length && !joined && !status.length) status.push(textsFor(lang === 'zh' ? 'zh' : 'en').ackWorking)
  return { steps, joined, status }
}
const isEmpty = (frame) => !frame.steps.length && !frame.joined && !frame.status.length

// The steps and the joined line, as the card's answer block writes them.
function bodyText(frame) {
  // ▸, not the card's ▶: Slack stores U+25B6 as the :arrow_forward: emoji (seen in
  // #sintbot-accept, 12-02), and this message carries no emoji.
  const steps = frame.steps.map((step) => '▸ ' + escapeText(step)).join('\n')
  return [steps, frame.joined ? escapeText(frame.joined) : ''].filter(Boolean).join('\n\n')
}
function statusText(frame) {
  return fitText(frame.status.map(escapeText).join('\n'), STATUS_MAX)
}
// A section holds 3000 characters counted after escaping: older lines go
// first, and a cut never leaves half an entity (`&am`).
const SECTION_MAX = 2900
function fitText(text, max = SECTION_MAX) {
  if (text.length <= max) return text
  const lines = text.split('\n')
  while (lines.length > 1 && lines.join('\n').length > max) lines.shift()
  const kept = lines.join('\n')
  return kept.length <= max ? kept : kept.slice(0, max - 1).replace(/&[a-z]*$/, '') + '…'
}

// A section with the steps, and a context block (small grey type) with the status lines.
function cardBlocks(frame, seq) {
  const blocks = []
  const body = bodyText(frame)
  if (body) blocks.push({ type: 'section', block_id: BLOCK_PREFIX + seq, text: { type: 'mrkdwn', text: fitText(body) } })
  if (frame.status.length) {
    blocks.push({ type: 'context', block_id: `${BLOCK_PREFIX}${seq}_status`, elements: [{ type: 'mrkdwn', text: statusText(frame) }] })
  }
  return blocks
}

// The same lines in one section, for a workspace without context blocks.
function sectionBlocks(frame, seq) {
  const text = fitText([bodyText(frame), statusText(frame)].filter(Boolean).join('\n\n'))
  return [{ type: 'section', block_id: BLOCK_PREFIX + seq, text: { type: 'mrkdwn', text } }]
}

// The top-level text: what a notification and a client without blocks show.
// The first grey line (what it is doing now, or how it ended), else the latest step.
function frameText(frame) {
  return escapeText(clip(frame.status[0] || frame.steps[frame.steps.length - 1] || frame.joined, 300))
}

const FINAL_RETRIES = 2
const FINAL_RETRY_MS = 1500

// Whether a message read back from Slack is one of these progress messages
// (also one an earlier version posted with a plan block).
function isProgressMessage(message) {
  const blocks = message && Array.isArray(message.blocks) ? message.blocks : []
  return blocks.some((block) => block && typeof block.block_id === 'string' && block.block_id.startsWith(BLOCK_PREFIX))
}

// An `invalid_blocks` that names the block type: this workspace (or client
// version) does not know the block. Without details Slack said nothing more
// specific, which is read the same way.
function unsupportedType(error) {
  const messages = error && error.payload && error.payload.response_metadata && error.payload.response_metadata.messages
  if (!Array.isArray(messages) || !messages.length) return true
  return messages.some((line) => /unsupported type|unknown type|invalid type/i.test(String(line)))
}

/**
 * One progress message. Nothing is posted until the first frame: `open`
 * puts a "Working…" frame in line on the next turn of the event loop, and a
 * frame given before then replaces it.
 * A frame: { steps: [text], joined: text, pulse: text, agents: [text] } while
 * running; the close: { outcome, steps, joined, ending: text }.
 * @param {object} o
 *   call          the adapter's Web API helper (form encoded, proxy aware)
 *   channel       Slack channel id
 *   threadTs      the thread the answer goes in, or null (a direct message)
 *   lang          'zh' | 'en': the words of a frame with nothing to show
 *   remember      (ts) => void: marks the message as the bot's own (loop guard)
 *   deleteMessage (channel, ts) => Promise<boolean>
 *   ledger        { opened(channel, ts), closed(channel, ts) } or null: the
 *                 messages still open, so a start after a force-kill can
 *                 take down what it left (src/slackprogressledger.js)
 *   state         shared state (tests); defaults to the process's
 */
function openSlackProgress({ call, channel, threadTs = null, lang = 'en', log = () => {}, remember = () => {},
  deleteMessage = null, ledger = null, state = processState, now = Date.now, defer = setImmediate, initial = null, retryMs = FINAL_RETRY_MS } = {}) {
  if (typeof call !== 'function' || typeof channel !== 'string' || !channel) return null
  let ts = null
  let seq = 0
  let pending = null
  let running = null
  let closed = false
  let dead = false
  let ownFallback = false
  let logged = false
  let finished = null
  const once = (line) => { if (!logged) { logged = true; try { log(line) } catch {} } }

  // One attempt at one frame; true when Slack took it.
  async function send(frame, { final = false, attempt = 0 } = {}) {
    const fallback = state.fallback || ownFallback
    seq += 1
    const body = { channel, text: frameText(frame), blocks: fallback ? sectionBlocks(frame, seq) : cardBlocks(frame, seq) }
    const first = !ts
    if (first) Object.assign(body, threadTs ? { thread_ts: threadTs } : {}, { unfurl_links: false, unfurl_media: false })
    else body.ts = ts
    try {
      const response = await call(first ? 'chat.postMessage' : 'chat.update', body, { retries: 0, retry429: final ? 1 : 0 })
      if (first) {
        if (response && typeof response.ts === 'string' && response.ts) {
          ts = response.ts
          try { remember(ts) } catch {}
          try { ledger?.opened(channel, ts) } catch {}
        }
        // Accepted without an id: nothing to update or delete later.
        else { dead = true; once('Slack progress message: posted without an id; not updated further') }
      }
      return true
    } catch (error) {
      const code = (error && error.code) || 'unknown'
      if (BLOCK_ERRORS.has(code) && !fallback) {
        if (unsupportedType(error)) {
          state.fallback = true
          if (!state.fallbackLogged) { state.fallbackLogged = true; try { log(`Slack context blocks unavailable (${code}); progress shows one section from now on`) } catch {} }
        } else ownFallback = true
        seq -= 1
        return send(frame, { final, attempt })
      }
      if (code === 'ratelimited' || code === 'rate_limited') {
        const wait = Number(error.payload && error.payload.retryAfterMs) || 1000
        state.quietUntil = Math.max(state.quietUntil, now() + wait)
        once(`Slack progress: rate limited, frames skipped for ${Math.ceil(wait / 1000)}s`)
        return false
      }
      // A first post that timed out may still have landed: posting again
      // could leave two, so this message stops here.
      if (first || GONE.has(code) || (error && (error.kind === 'fatal' || error.kind === 'channel'))) {
        dead = true
        once(`Slack progress stopped (${code})`)
        return false
      }
      // The closing frame is an update of a message that exists: sending it
      // again cannot leave a second one, so a transient failure gets two more tries.
      if (final && attempt < FINAL_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, retryMs))
        return send(frame, { final, attempt: attempt + 1 })
      }
      once(`Slack progress update skipped (${code})`)
      return false
    }
  }

  // `busy`, not `running`, says whether the loop runs: a loop that drops every
  // frame ends before its promise is even assigned.
  let busy = false
  function pump() {
    if (busy) return running
    busy = true
    running = (async () => {
      try {
        while (pending && !dead && !closed) {
          const frame = pending
          pending = null
          // While Slack asks the app to wait, frames are dropped; the next one shows the state.
          if (now() < state.quietUntil) continue
          await send(frame)
        }
      } catch (error) { once(`Slack progress error (${(error && error.message) || error})`) }
      finally { busy = false }
    })()
    return running
  }

  const handle = {
    update(frame) {
      if (closed || dead) return Promise.resolve()
      pending = normalizeFrame(frame, { lang })
      return pump()
    },
    close({ outcome = 'done', ...frame } = {}) {
      if (finished) return finished
      closed = true
      pending = null
      const end = OUTCOMES.has(outcome) ? outcome : 'done'
      // Crossed out of the ledger once it is gone or shows how the turn
      // ended; one that could not be closed stays for the next start.
      const forget = () => { try { if (ts) ledger?.closed(channel, ts) } catch {} }
      finished = (async () => {
        try { await running } catch {}
        if (!ts) return
        if (dead) { forget(); return }
        const last = DELETED.has(end) ? null : normalizeFrame(frame, { lang, closing: true })
        if (!last || isEmpty(last)) {
          try {
            if (deleteMessage) { if (await deleteMessage(channel, ts) !== false) forget() }
            else { try { remember(ts) } catch {} await call('chat.delete', { channel, ts }, { retries: 1 }); forget() }
          } catch (error) { once(`Slack progress message not deleted (${(error && error.code) || error})`) }
          return
        }
        try { ledger?.finishing(channel, ts) } catch {}
        if (await send(last, { final: true })) forget()
      })().catch(() => {})
      return finished
    },
    get ts() { return ts },
  }
  // The opening frame, unless the engine's first frame arrives first.
  // The engine may hand the first frame with the open (steps already known).
  defer(() => { if (!pending && !ts && !closed && !dead && !busy && !running) { pending = normalizeFrame(initial && typeof initial === 'object' ? initial : {}, { lang }); pump() } })
  return handle
}

module.exports = { openSlackProgress, normalizeFrame, cardBlocks, sectionBlocks, frameText, isProgressMessage,
  BLOCK_PREFIX, STEPS_KEPT, LINE_MAX, processState }
