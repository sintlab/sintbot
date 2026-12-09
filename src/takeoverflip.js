'use strict'
// A takeover card in a Feishu group (src/browserlink.js --send) follows its
// link: someone claimed it, the takeover ended, or nobody came before it
// expired. The console's takeover store calls these with what the card was
// attached with ({ cardId, chatId, pageTitle, pageUrl, minutes }).
const { buildTakeoverCard } = require('./platform/takeovercard')
const { redact } = require('./core/redact')

function takeoverCardHooks({ getConfig, log = () => {}, feishu = require('./platform/feishu'), now = Date.now } = {}) {
  let client = null, clientKey = ''
  const clientOf = cfg => {
    const key = `${cfg.feishu.appId}\n${cfg.feishu.appSecret}`
    if (!client || key !== clientKey) { client = feishu.feishuClient(cfg.feishu.appId, cfg.feishu.appSecret); clientKey = key }
    return client
  }
  // One card's updates go out one after another, each with a higher sequence
  // than the last (Feishu takes an update only with a higher one): a claim
  // and an end in the same second would otherwise share one, and the end
  // would be dropped.
  const cards = new Map() // cardId -> { chain, seq }
  const flip = state => meta => {
    const cfg = getConfig()
    if (!meta?.cardId || !meta.chatId || !cfg?.feishu?.appId || !cfg.feishu.appSecret) return
    const group = cfg.groups?.[meta.chatId] || {}
    const red = text => redact(text, { pii: group.redactPii !== false })
    const card = cards.get(meta.cardId) || { chain: Promise.resolve(), seq: 0 }
    cards.set(meta.cardId, card)
    const done = card.chain.then(() => {
      card.seq = Math.max(card.seq + 1, Math.floor(now() / 1000))
      return feishu.updateCardEntity(clientOf(cfg), meta.cardId, buildTakeoverCard({ ...meta, state, redact: red }), card.seq)
    }).then(() => log(`takeover card turned ${state}`), error => log(`takeover card not turned ${state}: ${error?.message || error}`))
    card.chain = done
    // Claimed is followed by ended; the others are the card's last state.
    if (state !== 'claimed') done.then(() => { if (cards.get(meta.cardId)?.chain === done) cards.delete(meta.cardId) })
    return done
  }
  return { onTakeoverClaim: flip('claimed'), onTakeoverExpire: flip('expired'), onTakeoverEnd: flip('ended') }
}

module.exports = { takeoverCardHooks }
