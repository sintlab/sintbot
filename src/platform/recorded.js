'use strict'

// A platform adapter seen through the console's conversation record. Every
// message that comes in through it and every text the service sends through
// it is offered to the record: `keep` (the core's keep step) says from the
// facts of that one call whether the line is kept and as what, and `record`
// stores the answer. Nothing here sorts lines.
//
// To the engine the wrapper is the adapter. Every property but the five
// covered here is the adapter's own, read from it as it is now (getters run
// on the adapter). A covered call is made on the adapter with the caller's
// exact arguments, and its outcome is the adapter's: a plain value is handed
// back as it is; a promise is followed by one that settles the same way (the
// same value, the same rejection, still unhandled if the caller leaves it so),
// with the line recorded once it has fulfilled. Recording is never awaited by
// the caller and its failures are only logged. A method the adapter lacks
// stays absent.
const { randomBytes } = require('node:crypto')

const MESSAGE_ID = /^om_[A-Za-z0-9_-]{1,124}$/
const COVERED = new Set(['start', 'replyOnce', 'reply', 'send', 'notice'])

// Whether a send went out, and the platform message id it reported: a string
// id, or the durable path's { code: 0, data: { message_id } }. Null, false or
// a non-zero code is a send that did not go out.
function sentId(result) {
  if (result === null || result === undefined || result === false) return { sent: false, id: null }
  if (typeof result === 'string') return { sent: true, id: MESSAGE_ID.test(result) ? result : null }
  if (typeof result === 'object') {
    if (Object.hasOwn(result, 'code') && result.code !== 0) return { sent: false, id: null }
    const id = result.data?.message_id ?? result.message_id
    return { sent: true, id: typeof id === 'string' && MESSAGE_ID.test(id) ? id : null }
  }
  return { sent: true, id: null }
}

function recordPlatform(adapter, { name = '', keep, record, isBound, log = () => {} } = {}) {
  if (!adapter || typeof adapter !== 'object' || typeof keep !== 'function' ||
      typeof record !== 'function' || typeof isBound !== 'function' || typeof log !== 'function') {
    throw new TypeError('recorded platform needs an adapter and explicit record hooks')
  }
  const note = error => {
    try { log(`Conversation record${name ? ` (${name})` : ''}: ${error?.message || String(error)}`) } catch {}
  }
  // One line offered to the record. Never throws.
  function offer(way, chatId, content, { notice = false, id = null, replyTo = null, sender = '', at = null } = {}) {
    try {
      if (typeof chatId !== 'string' || !chatId) return
      const verdict = keep({ way, notice, plain: typeof content === 'string', bound: isBound(chatId) === true })
      if (verdict?.keep !== true) return
      const line = id || `oc_rec_${randomBytes(12).toString('hex')}`
      record(chatId, verdict.as === 'in'
        ? { t: 'in', id: line, at, sender: typeof sender === 'string' ? sender : '', text: content }
        : { t: 'out', id: line, tone: verdict.tone, text: content, ...(typeof replyTo === 'string' && replyTo ? { replyTo } : {}) })
    } catch (error) { note(error) }
  }
  // After a send: what the caller gets back. A promise is followed, not
  // watched from the side: a handler hung on the adapter's own promise would
  // count as handling its rejection, and a failure nobody handles would no
  // longer surface. A plain value is looked at once the call has returned.
  function beside(result, sent) {
    const look = value => {
      try {
        const out = sentId(value)
        if (out.sent) sent(out.id)
      } catch (error) { note(error) }
    }
    try {
      if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
        return Promise.resolve(result).then(value => { look(value); return value })
      }
      queueMicrotask(() => look(result))
    } catch (error) { note(error) }
    return result
  }
  const call = (prop, args) => Reflect.apply(Reflect.get(adapter, prop), adapter, args)
  const covered = {
    start(...args) {
      const handler = args[0]
      if (typeof handler === 'function') {
        args[0] = function (...given) {
          const taken = Reflect.apply(handler, this, given)
          // A message the service did not take was not given to the bot and
          // is not offered: the handler returned nothing (the route is not
          // open yet) or said at once that it ignored it (a conversation it
          // does not serve). Anything else is offered once this call returns.
          try {
            const ignored = taken === undefined || taken !== null && typeof taken === 'object' &&
              typeof taken.then !== 'function' && taken.ignored === true
            if (!ignored) {
              const msg = given[0]
              const facts = [msg?.chatId, msg?.text, { id: typeof msg?.msgId === 'string' && msg.msgId.length <= 256 ? msg.msgId : null,
                sender: msg?.senderName, at: Number.isFinite(msg?.createTimeMs) ? msg.createTimeMs : null }]
              queueMicrotask(() => offer('in', ...facts))
            }
          } catch (error) { note(error) }
          return taken
        }
      }
      return call('start', args)
    },
    replyOnce(...args) {
      const result = call('replyOnce', args)
      const [target, content, mark] = args
      return beside(result, id => offer('reply-once', target?.chatId, content,
        { notice: mark?.notice === true, id, replyTo: target?.messageId }))
    },
    reply(...args) {
      const result = call('reply', args)
      const [target, content] = args
      return beside(result, id => offer('reply', target?.chatId, content, { id, replyTo: target?.messageId }))
    },
    send(...args) {
      const result = call('send', args)
      const [chatId, content] = args
      return beside(result, id => offer('send', chatId, content, { id }))
    },
    notice(...args) {
      const result = call('notice', args)
      const [chatId, content, replyTo] = args
      return beside(result, id => offer('notice', chatId, content, { id, replyTo }))
    },
  }
  return new Proxy(adapter, {
    get(target, prop) {
      const own = Reflect.get(target, prop)
      if (!COVERED.has(prop) || typeof own !== 'function') return own
      // A frozen method must read as itself (a proxy may not report another value).
      const fixed = Reflect.getOwnPropertyDescriptor(target, prop)
      return fixed && fixed.configurable === false && fixed.writable === false ? own : covered[prop]
    },
  })
}

module.exports = { recordPlatform, sentId }
