/* Injected into the console's existing script; no framework or extra connection. */

// What a message says, drawn: text in, markup out, nothing else read or
// written. Every character of the source is escaped before a tag is put
// around it; a link opens only http, https or mailto; an image is given as
// its link, never loaded; a link to a file by its path is given its words and
// the path (`data-path`), which the page ties to a file the turn lists. `blocks` gives one piece of markup per top-level
// block, so a text that is still arriving redraws only the blocks that changed.
const pjMarkdown = (() => {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/
  const HEAD = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/
  const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
  const ITEM = /^( *)([-*+•·]|\d{1,9}[.)、])[ \t]+(.*)$/
  const QUOTE = /^ {0,3}>[ \t]?(.*)$/
  const ROWSEP = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/
  const DEPTH = 6, CODE_FOLD = 24
  const blank = line => !/\S/.test(line)
  const indentOf = line => line.length - line.replace(/^ +/, '').length

  function inline(text) {
    const kept = []
    const keep = markup => { kept.push(markup); return '\u0000' + (kept.length - 1) + '\u0000' }
    let h = esc(String(text).replace(/\u0000/g, ''))
    h = h.replace(/(`+)([^`\n]|[^`\n][^\n]*?[^`\n])\1(?!`)/g, (m, ticks, code) => keep('<code>' + code + '</code>'))
    // Spans are bounded: an unclosed mark on a very long line costs one look ahead, not the whole line each time.
    const spans = s => s.replace(/\*\*(?=\S)([^\n]{0,600}?\S)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w\\])\*(?=[^\s*])([^*\n]{0,600}?[^\s*])\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/~~(?=\S)([^\n]{0,600}?\S)~~/g, '<del>$1</del>')
    const link = (label, url) => keep('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>')
    h = h.replace(/(!?)\[([^\]\n]{1,300})\]\(((?:https?:\/\/|mailto:)[^\s)]{1,2000})\)/g, (m, bang, label, url) => link(spans(label), url))
    // A file by its path: with a folder or an ending, and no scheme, so `a[i](x)` in plain words stays as written.
    h = h.replace(/!?\[([^\]\n]{1,300})\]\((&lt;)?((?![a-z][\w+.-]+:(?!\d)|\/\/|#)[^()\n\u0000]{1,500}?)(?:&gt;)?\)/gi, (m, label, angle, file) =>
      /\.[a-z0-9]{1,8}(?::\d+){0,2}$/i.test(file) || (file.includes('/') && !/^\d+(?:\/\d+)+$/.test(file) && (angle || !/\s/.test(file))) ? keep('<a class="pj-file" data-path="' + file + '">' + spans(label) + '</a>') : m)
    h = h.replace(/(^|[\s(（「【，。：；、>])(https?:\/\/[^\s<>）」】，。；、]{1,2000})/g, (m, lead, url) => {
      const tail = /[.,;:!?)'"]+$/.exec(url.replace(/&(?:amp|quot|#39);$/, ''))?.[0] || ''
      const bare = tail ? url.slice(0, -tail.length) : url
      return lead + link(bare, bare) + tail
    })
    // What was kept may hold something kept before it (code in a link's words), never after, so this ends.
    const back = s => s.replace(/\u0000(\d+)\u0000/g, (m, i) => back(kept[Number(i)]))
    return back(spans(h))
  }
  const lines = text => inline(text.replace(/^\n+|\n+$/g, '')).replace(/\n/g, '<br>')

  function cells(row) {
    const inner = row.trim().replace(/^\|/, '').replace(/\|$/, '')
    const out = []; let cur = '', tick = false
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i]
      if (c === '\\' && inner[i + 1] === '|') { cur += '|'; i++ }
      else if (c === '`') { tick = !tick; cur += c }
      else if (c === '|' && !tick) { out.push(cur.trim()); cur = '' }
      else cur += c
    }
    out.push(cur.trim())
    return out
  }

  // The blocks of `src`, top to bottom: { html, open }. `open` marks a code
  // block whose closing fence has not arrived.
  function blocks(src, depth = 0) {
    const L = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n'), out = []
    const startsBlock = i => FENCE.test(L[i]) || HEAD.test(L[i]) || RULE.test(L[i]) || ITEM.test(L[i]) || QUOTE.test(L[i]) ||
      (L[i].includes('|') && i + 1 < L.length && ROWSEP.test(L[i + 1]) && L[i + 1].includes('-'))
    let i = 0
    while (i < L.length) {
      const line = L[i]
      if (blank(line)) { i++; continue }
      let m
      if ((m = FENCE.exec(line))) {
        const mark = m[1][0], size = m[1].length, lang = m[2].replace(/[^\w+#.-]/g, '').slice(0, 24), pad = indentOf(line), body = []
        let closed = false; i++
        for (; i < L.length; i++) {
          const end = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(L[i])
          if (end && end[1][0] === mark && end[1].length >= size) { closed = true; i++; break }
          body.push(L[i].slice(Math.min(pad, indentOf(L[i]))))
        }
        out.push({ open: !closed, html: '<div class="pj-code' + (body.length > CODE_FOLD ? ' fold' : '') + '"><div class="pj-code-h"><span>' + esc(lang) + '</span>' +
          '<button type="button" data-act="copy"></button></div><pre><code>' + esc(body.join('\n')) + '</code></pre>' +
          (body.length > CODE_FOLD ? '<button type="button" class="pj-code-more" data-act="unfold" data-n="' + body.length + '"></button>' : '') + '</div>' })
        continue
      }
      if ((m = HEAD.exec(line))) { const tag = m[1].length <= 2 ? 'h3' : 'h4'; out.push({ html: '<' + tag + '>' + inline(m[2]) + '</' + tag + '>' }); i++; continue }
      if (RULE.test(line)) { out.push({ html: '<hr>' }); i++; continue }
      if (QUOTE.test(line)) {
        const body = []
        for (; i < L.length && !blank(L[i]); i++) { const q = QUOTE.exec(L[i]); if (!q && startsBlock(i)) break; body.push(q ? q[1] : L[i]) }
        out.push({ html: '<blockquote>' + (depth < DEPTH ? html(body.join('\n'), depth + 1) : '<p>' + lines(body.join('\n')) + '</p>') + '</blockquote>' })
        continue
      }
      if (line.includes('|') && i + 1 < L.length && ROWSEP.test(L[i + 1]) && L[i + 1].includes('-')) {
        const head = cells(line), align = cells(L[i + 1]).map(c => /^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : '')
        const at = n => align[n] ? ' style="text-align:' + align[n] + '"' : ''
        const rows = []
        for (i += 2; i < L.length && !blank(L[i]) && L[i].includes('|'); i++) rows.push(cells(L[i]))
        out.push({ html: '<div class="pj-tbl"><table><thead><tr>' + head.map((c, n) => '<th' + at(n) + '>' + inline(c) + '</th>').join('') + '</tr></thead><tbody>' +
          rows.map(r => '<tr>' + head.map((_, n) => '<td' + at(n) + '>' + inline(r[n] || '') + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>' })
        continue
      }
      if ((m = ITEM.exec(line)) && depth < DEPTH) {
        // One list: items whose marker sits at this indent (or one past it) and is of this kind.
        const base = m[1].length, ordered = /\d/.test(m[2]), start = ordered ? parseInt(m[2], 10) : 0, items = []
        while (i < L.length) {
          const it = ITEM.exec(L[i])
          if (!it || it[1].length > base + 1 || it[1].length < base || /\d/.test(it[2]) !== ordered) break
          const inner = it[1].length + it[2].length + 1, body = [it[3]]
          let fence = null
          for (i++; i < L.length; i++) {
            const row = L[i], f = FENCE.exec(row)
            if (fence) { body.push(row.slice(Math.min(inner, indentOf(row)))); if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2]) fence = null; continue }
            if (blank(row)) {
              // A blank line stays in the item only when what follows is still part of it.
              let j = i + 1; while (j < L.length && blank(L[j])) j++
              if (j >= L.length || indentOf(L[j]) <= base + 1) break
              body.push(''); continue
            }
            const next = ITEM.exec(row)
            if (next && next[1].length <= base + 1) break
            if (indentOf(row) <= base && (startsBlock(i) || blank(L[i - 1]))) break
            if (f && indentOf(row) > base) fence = f[1]
            body.push(row.slice(Math.min(inner, indentOf(row))))
          }
          let task = ''
          const box = /^\[([ xX])\][ \t]+/.exec(body[0])
          if (box) { task = '<i class="pj-chk"' + (box[1] === ' ' ? '' : ' data-on') + '></i>'; body[0] = body[0].slice(box[0].length) }
          const parts = blocks(body.join('\n'), depth + 1)
          const only = parts.length === 1 && /^<p>/.test(parts[0].html)
          items.push('<li' + (task ? ' class="pj-task"' : '') + '>' + task + (only ? parts[0].html.slice(3, -4) : parts.map(p => p.html).join('')) + '</li>')
          while (i < L.length && blank(L[i])) {
            // Blank lines between two items of the same list do not end it.
            let j = i; while (j < L.length && blank(L[j])) j++
            const again = j < L.length && ITEM.exec(L[j])
            if (again && again[1].length >= base && again[1].length <= base + 1 && /\d/.test(again[2]) === ordered) i = j; else break
          }
        }
        out.push({ html: ordered ? '<ol' + (start !== 1 && start >= 0 ? ' start="' + start + '"' : '') + '>' + items.join('') + '</ol>' : '<ul>' + items.join('') + '</ul>' })
        continue
      }
      if ((m = /^ {0,3}\*\*([^*\n]{1,80})\*\*[:：]?[ \t]*$/.exec(line)) && (i + 1 >= L.length || blank(L[i + 1]) || ITEM.test(L[i + 1]))) { out.push({ html: '<h4>' + inline(m[1]) + '</h4>' }); i++; continue }
      const para = [line]
      for (i++; i < L.length && !blank(L[i]) && !(depth < DEPTH && startsBlock(i)); i++) para.push(L[i])
      out.push({ html: '<p>' + lines(para.map(l => l.replace(/^ +/, '')).join('\n')) + '</p>' })
    }
    return out
  }
  function html(src, depth = 0) { return blocks(src, depth).map(b => b.html).join('') }
  return { blocks, html, inline }
})()
// Which file of turn `b` a link's path means: { key } an image in the viewer, { file } another file, or null. A file in
// the project (`root`) is known by its path there, so of two of one name the right one opens. Only a bare name, or a
// path outside the project, is taken by its name, and then only when the turn sent one file of that name.
const pjFileOf = (raw, root, b) => {
  let at = String(raw); try { at = decodeURIComponent(at) } catch {}
  at = at.replace(/\\/g, '/').replace(/(?::\d+){1,2}$/, '').replace(/^\.\//, '')
  if (root && at.startsWith(root + '/')) at = at.slice(root.length + 1)
  const media = b.named?.media?.items || [], i = media.findIndex(item => item.ref === 'p:' + at)
  if (i >= 0) return { at, key: ':n:' + i }
  const file = (b.named?.files || []).find(f => f.ref === 'p:' + at)
  if (file) return { at, file }
  const sent = [...(b.sent?.items || []).map((item, n) => ({ item, hit: { at, key: ':s:' + n } })), ...(b.sentFiles || []).map(f => ({ item: f, hit: { at, file: f } }))]
  const paths = x => b.sentAt?.[x.item.ref] || []
  const same = sent.filter(x => paths(x).includes(at))
  if (same.length) return same.at(-1).hit
  const outside = /^(?:\/|~|[a-z]:)/i.test(at)
  if (at.includes('/') && !outside) return { at }
  const name = at.slice(at.lastIndexOf('/') + 1), byName = sent.filter(x => x.item.name === name && !(outside && paths(x).length))
  return byName.length === 1 ? byName[0].hit : { at }
}
/* end pjMarkdown */

// The running/queued readout in the page header while Overview is open. The
// projects, their state and their tasks are drawn by projectPage, below.
const activityPanel = (() => {
  let capacityNode = null, scheduled = false
  const tr = (zh, english) => langOf() === 'en' ? english : zh
  const node = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n }
  const text = (n, value) => { if (n.textContent !== value) n.textContent = value }
  function setup() {
    if (capacityNode) return
    capacityNode = node('span', 'la-capacity'); capacityNode.setAttribute('data-i18n-skip', ''); capacityNode.dataset.for = 'overview'
    capacityNode.append(node('span'), node('span', 'la-slots'), node('b', 'la-cap'), node('span', 'la-q'))
  }
  function paint() {
    if (!capacityNode?.isConnected) return
    const concurrency = S?.live?.concurrency, capacity = concurrency?.max ?? S?.agent?.maxConcurrent ?? 0
    const running = concurrency?.active ?? Object.values(S?.live?.groups || {}).filter(g => g.busy).length
    const [capLabel, slots, capText, capQueue] = capacityNode.children
    text(capLabel, tr('并发', 'Slots'))
    const want = capacity > 0 && capacity <= 8 ? capacity : 0
    if (slots.children.length !== want) slots.replaceChildren(...Array.from({ length: want }, () => node('i')))
    ;[...slots.children].forEach((slot, i) => slot.classList.toggle('on', i < running))
    // The running count as a readout beside disk and memory: the number, then the cap as a small dimmed unit.
    if (capText.textContent !== running + (capacity > 0 ? '/' + capacity : '')) capText.replaceChildren(String(running), ...(capacity > 0 ? [node('small', '', '/' + capacity)] : []))
    text(capQueue, S?.live?.queue ? tr('排队 ', 'queued ') + S.live.queue : '')
  }
  function schedule() {
    if (scheduled || document.hidden) return
    scheduled = true; requestAnimationFrame(() => { scheduled = false; paint() })
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule() })
  new MutationObserver(schedule).observe(document.documentElement, { attributes: true, attributeFilter: ['data-lang'] })
  return {
    preserve() {},
    mount() { setup(); const slot = document.getElementById('pSlot'); if (slot && capacityNode.parentNode !== slot) slot.append(capacityNode); schedule() },
    // Called on load and on every reconnect: the open project reads its conversation again.
    sync() { projectPage.resync(); return Promise.resolve() },
    reset() {},
    receive(data) { projectPage.activity(data) },
    live() { schedule() },
    connected(value) { projectPage.connected(value) },
  }
})()

// One page per project (a group, a channel or a local conversation): its
// state, its conversation and the box to write to it; and the list of projects
// in the sidebar. What a row is, how rows group into a task and which state a
// task shows come with the data (/api/conversation, S.groupsView); this file
// draws them and keeps every word in both languages.
const projectPage = (() => {
  const en = () => langOf() === 'en'
  const tr = (zh, english) => en() ? english : zh
  const node = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n }
  const put = (n, value) => { if (n.textContent !== value) n.textContent = value }
  const html = (n, value) => { if (n._html !== value) { n._html = value; n.innerHTML = value } }
  const num = n => n == null ? '—' : n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n)
  const zone = () => S?.timezone || 'Asia/Shanghai'
  const stamp = ts => ts ? new Date(ts).toLocaleTimeString(en() ? 'en-GB' : 'zh-CN', { hour: '2-digit', minute: '2-digit', timeZone: zone() }) : ''
  const dayKey = ts => new Intl.DateTimeFormat('en-CA', { timeZone: zone() }).format(new Date(ts))
  function dayLabel(ts) {
    const key = dayKey(ts), now = Date.now()
    if (key === dayKey(now)) return tr('今天', 'Today')
    if (key === dayKey(now - 864e5)) return tr('昨天', 'Yesterday')
    return new Intl.DateTimeFormat(en() ? 'en-US' : 'zh-CN', { timeZone: zone(), month: 'short', day: 'numeric', weekday: 'short',
      ...(key.slice(0, 4) !== dayKey(now).slice(0, 4) ? { year: 'numeric' } : {}) }).format(new Date(ts))
  }
  const clock = ms => {
    const t = Math.max(0, Math.floor((ms || 0) / 1000)), h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), sec = String(t % 60).padStart(2, '0')
    if (h) return en() ? `${h}h ${String(m).padStart(2, '0')}m` : `${h}小时${String(m).padStart(2, '0')}分`
    return m ? (en() ? `${m}m ${sec}s` : `${m}分${sec}秒`) : (en() ? +sec + 's' : +sec + '秒')
  }

  const STATUS = { idle: ['空闲', 'Idle'], busy: ['处理中', 'Working'], held: ['挂起', 'On hold'], paused: ['已暂停', 'Paused'], fault: ['需要处理', 'Needs attention'], off: ['未运行', 'Not running'] }
  const PHASE = { run: ['处理中', 'Working'], finish: ['收尾中', 'Wrapping up'], wait: ['等待空位', 'Waiting for a slot'], queue: ['排队中', 'Queued'], pending: ['处理中', 'Working'] }
  const TAG = { queued: ['排队中', 'Queued'], running: ['处理中', 'Working'], sending: ['回复发送中', 'Sending reply'], waiting: ['等待处理', 'Waiting'],
    silent: ['无需回复', 'No reply needed'], settled: ['记录已结清', 'Record settled'], stopped: ['已停止', 'Stopped'], recalled: ['已撤回', 'Recalled'],
    timeout: ['已超时', 'Timed out'], error: ['失败', 'Failed'], 'not-started': ['未启动', 'Not started'], unknown: ['结果待核实', 'Unconfirmed'] }
  const KEY = { fresh: ['新对话', 'New conversation'], pause: ['暂停', 'Pause'], resume: ['恢复', 'Resume'], stop: ['停止', 'Stop'] }
  const KEY_ICON = { fresh: 'rotate', pause: 'pause', resume: 'play', stop: 'square' }
  const WHY = { unsupported: ['这一版不支持', 'not in this version'], local: ['本机对话不用暂停', 'a local conversation needs no pause'], held: ['挂起中不可用', 'on hold'],
    paused: ['暂停中不可用', 'paused'], fault: ['需要先处理', 'needs attention first'], off: ['服务没在运行', 'the service is not running'],
    busy: ['空闲时可用', 'available when idle'], idle: ['没有运行中的任务', 'no task is running'], blocked: ['现在不能发', 'not accepted right now'] }
  const SAY_BLOCKED = { 'not-serving': ['服务还没就绪', 'the service is not ready'], paused: ['已暂停，恢复后再发', 'paused; resume first'], held: ['挂起中，先处理上面那一条', 'on hold; settle the notice above first'],
    upgrading: ['正在升级，一分钟后再试', 'upgrading; try again in a minute'], busy: ['正在停止任务，稍后再发', 'a task is stopping; try again shortly'], 'queue-full': ['排队已经满了，稍后再发', 'the queue is full; try again shortly'] }
  const ACCESS = { full: ['完全访问', 'Full access'], allowlist: ['白名单', 'Allowlist'], readonly: ['只读', 'Read-only'] }
  const PLATFORM = { feishu: ['飞书', 'Feishu'], wecom: ['企业微信', 'WeCom'], slack: ['Slack', 'Slack'], local: ['本机', 'Local'] }
  const NOUN = { group: ['群', 'group'], channel: ['频道', 'channel'], dm: ['私聊', 'DM'], chat: ['单聊', 'chat'], conversation: ['对话', 'conversation'] }
  const word = (table, code) => table[code] ? tr(...table[code]) : ''

  let selected = '', navRoot = null, listNode = null, listSig = '', page = null, online = true, restored = false, query = '', table = null, tableSig = ''
  const unread = new Set(), chats = new Map(), drafts = new Map()

  const enabled = () => !!S?.runtimeCapabilities
  const groups = () => S?.groups || []
  const groupOf = id => groups().find(g => g.chatId === id) || null
  const viewOf = id => typeof gvOf === 'function' ? gvOf(id) : null
  const liveOf = id => S?.live?.groups?.[id] || {}
  const nameOf = g => (typeof gName === 'function' ? gName(g) : g.name) || g.chatId.slice(-8)
  const pageOn = () => !!document.getElementById('project')?.classList.contains('on')
  const control = (v, id) => (v?.controls || []).find(c => c && c.id === id) || null
  const lampOf = (v, g) => {
    const s = v?.status || (g?.paused ? 'paused' : 'off')
    return s === 'busy' ? 'busy' : s === 'held' || s === 'fault' ? 'ask' : s === 'idle' ? 'idle' : 'off'
  }
  const modelText = g => {
    const b = g.brain || { provider: g.effectiveProvider || g.provider || S.defaultProvider, model: '' }
    return [b.provider, b.model ? (typeof modelName === 'function' ? modelName(b.model) : '') || b.model : ''].filter(Boolean).join(' · ')
  }
  const chatOf = id => {
    let st = chats.get(id)
    if (!st) { st = { blocks: [], before: null, loaded: false, loading: false, older: false, error: '', session: null, storageError: false, dirty: false, timer: 0, lastAt: 0, nodes: new Map(), first: true }; chats.set(id, st) }
    return st
  }

  function style() {
    if (document.getElementById('pjStyle')) return
    const css = node('style'); css.id = 'pjStyle'; css.textContent = `
      .la-capacity{display:inline-flex;align-items:center;gap:8px;font-size:12px;color:var(--faint);font-variant-numeric:tabular-nums;white-space:nowrap}
      .la-capacity .la-slots{display:inline-flex;gap:3px}.la-capacity .la-slots i{display:block;width:12px;height:4px;border-radius:2px;background:var(--line-hi)}
      /* sidebar: the projects */
      .app[data-nav=projects] nav button:is([data-tab=groups],[data-tab=playground]){display:none}
      .pjnav{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;margin-top:10px}.pjnav[hidden]{display:none}
      .pjnav-h{flex:none;display:flex;align-items:center;justify-content:space-between;height:28px;padding:0 3px 0 11px;font:400 11px/16px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--faint)}
      :root[data-lang=zh] .pjnav-h{letter-spacing:.03em}
      .pjnav-h .iconbtn{width:22px;height:22px;background:transparent;border-color:transparent;box-shadow:none;color:var(--faint)}.pjnav-h .iconbtn:hover{color:var(--ink);background:var(--sb-tint)}
      .pjnav-h .iconbtn .ic{--s:14}
      .pj-q{flex:none;height:26px;margin:0 0 4px;padding:0 8px;font-size:12px}.pj-q[hidden]{display:none}
      .pj-list{flex:0 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:2px;padding:3px;border-radius:7px;background:var(--sb-well);box-shadow:var(--sb-sunk);scrollbar-width:thin}
      .pj-item{position:relative;flex:none;display:flex;align-items:center;border:1px solid transparent;border-radius:var(--r-ctl)}
      .pj-go{appearance:none;flex:1;min-width:0;display:flex;align-items:center;gap:9px;height:28px;padding:0 6px 0 9px;border:0;border-radius:inherit;background:none;color:var(--dim);font:400 13px/20px var(--sans);text-align:left;cursor:pointer;transition:var(--tr-ui)}
      .pj-go:hover{color:var(--ink)}.pj-go:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
      .pj-item.on{background:var(--sb-key);box-shadow:var(--sb-lift)}.pj-item.on .pj-go{color:var(--ink);font-weight:500}
      .pj-item.dragging{opacity:.4}
      .pj-nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .pj-new{flex:none;width:6px;height:6px;border-radius:50%;background:var(--ember)}.pj-new[hidden]{display:none}
      .pj-plat{flex:none;display:inline-flex;align-items:center;color:var(--muted)}.pj-plat .ic{--s:14;margin:0}
      .pj-item .drag{position:absolute;right:2px;top:50%;transform:translateY(-50%);display:none;padding:4px 2px;color:var(--faint);cursor:grab;background:inherit}.pj-item .drag .ic{--s:12}
      .pj-list[data-sort] .pj-item:hover .drag{display:inline-flex}.pj-list[data-sort] .pj-item:hover :is(.pj-plat,.pj-new){visibility:hidden}
      .pj-lamp{flex:none;width:7px;height:7px;border-radius:50%;background:var(--sb-lamp);box-shadow:inset 0 0 0 .5px rgba(0,0,0,.14)}
      .pj-lamp[data-s=busy]{background:var(--st-busy);box-shadow:0 0 0 2.5px rgba(var(--signal-rgb),.17);animation:sb-lamp 1.8s ease-in-out infinite}
      .pj-lamp:is([data-s=ask],[data-s=bad]){background:none;box-shadow:inset 0 0 0 1.5px var(--st-fail)}.pj-lamp[data-s=off]{background:none;box-shadow:inset 0 0 0 1.5px var(--sb-fg3)}
      .pj-lamp[data-s=ok]{background:var(--ok-dot);box-shadow:none}
      .pj-none{padding:8px 9px;font-size:12px;line-height:18px;color:var(--faint)}
      .pj-unb{appearance:none;flex:none;margin:6px 3px 0;padding:4px 8px;border:0;border-radius:var(--r-ctl);background:none;color:var(--dim);font:400 12px/18px var(--sans);text-align:left;cursor:pointer}
      .pj-unb:hover{color:var(--ink);background:var(--sb-tint)}.pj-unb[hidden]{display:none}.pj-unb .pj-lamp{display:inline-block;margin-right:8px;vertical-align:1px}
      .pj-menu{position:fixed;z-index:60;min-width:168px;padding:4px;border-radius:8px;background:var(--sb-plate-plain);box-shadow:var(--sb-edge),0 8px 24px -8px rgba(0,0,0,.35)}
      .pj-menu button{appearance:none;display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 10px;border:0;border-radius:var(--r-ctl);background:none;color:var(--ink);font:400 13px/20px var(--sans);text-align:left;cursor:pointer}
      .pj-menu button:hover,.pj-menu button:focus-visible{background:var(--sb-tint-on);outline:0}.pj-menu .ic{--s:14;color:var(--faint)}
      /* overview: one row per project */
      .pj-ov{margin:8px 0;padding:0;overflow:hidden}.pj-ov [hidden]{display:none!important}
      .pj-ov-h{display:flex;align-items:center;gap:12px;min-height:42px;padding:8px 12px 8px 16px;box-shadow:inset 0 -1px 0 var(--sb-part)}
      .pj-ov-h b{font-size:13px;line-height:20px;font-weight:500}.pj-ov-h span{flex:1;min-width:0;font-size:12px;color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
      .pj-ov-h .iconbtn .ic{--s:14}
      .pj-row{display:grid;grid-template-columns:minmax(150px,1.5fr) minmax(110px,.9fr) minmax(150px,1.3fr) minmax(130px,1fr) 84px minmax(110px,.9fr);column-gap:16px;align-items:center;width:100%;min-height:36px;padding:0 16px;border:0;background:none;color:var(--dim);font:400 12px/18px var(--sans);text-align:left;box-shadow:inset 0 -1px 0 var(--sb-part)}
      .pj-row>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .pj-row.pj-th{min-height:28px;font:400 10px/14px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--faint)}:root[data-lang=zh] .pj-row.pj-th{letter-spacing:.03em}
      button.pj-row{appearance:none;cursor:pointer;transition:background-color var(--dur) var(--ease)}button.pj-row:hover{background:var(--sb-tint)}button.pj-row:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
      button.pj-row:last-child{box-shadow:none}
      .pj-row .pj-c-name{display:flex;align-items:center;gap:9px;font-size:13px;line-height:20px;font-weight:500;color:var(--ink)}.pj-row .pj-c-name span{min-width:0;overflow:hidden;text-overflow:ellipsis}
      .pj-row .pj-c-name .pj-plat{flex:none}.pj-row .pj-c-name .pj-plat .ic{--s:14}
      .pj-row .pj-c-state[data-s=busy]{color:var(--ember)}.pj-row .pj-c-state[data-s=ask]{color:var(--fail)}.pj-row .pj-c-state[data-s=off]{color:var(--muted)}
      .pj-row .pj-c-model[data-na]{color:var(--muted)}.pj-row .pj-c-model small{font-size:11px;color:var(--faint)}
      .pj-row .pj-c-ctx{display:flex;align-items:center;gap:8px;font-variant-numeric:tabular-nums}.pj-row .pj-c-ctx .pj-track{flex:1;max-width:96px;min-width:0;margin:0}.pj-row .pj-c-ctx b{flex:none;min-width:30px;font-weight:400;color:var(--dim)}
      .pj-row .pj-c-ctx b[data-hi]{color:var(--warn-ink,var(--warn));font-weight:500}.pj-row .pj-c-ctx[data-na] .pj-track{display:none}
      .pj-row .pj-c-access[data-risk]{color:var(--ink)}
      .pj-ov-none{padding:14px 16px;font-size:13px;color:var(--faint)}
      @media(max-width:1000px){.pj-row{grid-template-columns:minmax(140px,1.5fr) minmax(100px,.9fr) minmax(140px,1.3fr) minmax(110px,1fr)}.pj-row>:nth-child(n+5){display:none}}
      @media(max-width:640px){.pj-row{grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);padding:0 12px}.pj-row>:nth-child(n+3){display:none}.pj-ov-h{padding-left:12px}}
      /* page header: the project's name, where it lives, its run keys */
      .main:has(#project.on) .ptitle>[data-for=project]{display:inline-flex;align-items:center;gap:9px;min-width:0}
      .main:has(#project.on) .pslot>[data-for=project]{display:flex}
      .main:has(#project.on) .svwrap{display:none}
      .main:has(#project.on) .phead{padding-right:24px}
      .pjmeta{display:none;align-items:center;gap:8px;min-width:0;flex:0 1 auto;overflow:hidden;font-size:11px;line-height:18px;color:var(--faint);white-space:nowrap}
      .main:has(#project.on) .pjmeta{display:flex}
      .pjmeta .pj-badge{flex:none;padding:0 6px;border-radius:2px;box-shadow:inset 0 0 0 .5px var(--line-hi);font:400 10px/16px var(--mono);letter-spacing:.04em;color:var(--dim)}
      .pjmeta .pj-badge[data-risk]{color:var(--ink);box-shadow:inset 0 0 0 1px var(--sb-fg3)}
      .pjmeta .pj-path{min-width:0;overflow:hidden;text-overflow:ellipsis;font-family:var(--mono)}.pjmeta .pj-bad{flex:none;color:var(--fail)}
      .pj-keys{align-items:center;gap:6px}.pj-keys .iconbtn[aria-disabled=true]{opacity:.38;cursor:default}
      .pj-keys .iconbtn.live{color:var(--ember)}.pj-keys .pj-div{width:1px;height:16px;margin:0 2px;background:var(--line-hi)}
      /* the page: strip, flow, dock */
      .main:has(#project.on) .pbody{padding:0;overflow:hidden;display:flex;flex-direction:column;scrollbar-gutter:auto}
      #project{max-width:none}#project.on{flex:1;min-height:0;display:flex;flex-direction:column}
      .pj{flex:1;min-height:0;display:flex;flex-direction:column;position:relative}.pj [hidden]{display:none!important}
      /* the strip: one line, four cells divided by hairlines; label, value, a short aside */
      .pj-strip{flex:none;display:flex;height:40px;background:var(--sb-plate-plain);box-shadow:inset 0 -1px 0 var(--sb-part),0 1px 0 var(--sb-part-hi);position:relative;z-index:1}
      .pj-cell{flex:0 1 auto;min-width:0;display:flex;align-items:center;gap:10px;height:100%;padding:0 16px;border:0;border-left:1px solid var(--sb-part);box-shadow:inset 1px 0 0 var(--sb-part-hi);background:none;color:inherit;font:inherit;text-align:left;white-space:nowrap}
      .pj-cell:first-child{padding-left:24px;border-left:0;box-shadow:none}.pj-cell[data-cell=context]{flex:1 1 0}.pj-cell[data-cell=model]{flex:0 1 auto}.pj-cell:last-child{padding-right:24px}
      button.pj-cell{appearance:none;cursor:pointer;transition:background-color var(--dur) var(--ease)}button.pj-cell:hover{background:var(--sb-tint)}button.pj-cell:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
      .pj-k{flex:none;font:400 10px/16px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--faint)}:root[data-lang=zh] .pj-k{letter-spacing:.03em}
      .pj-v{flex:0 1 auto;display:flex;align-items:baseline;gap:8px;min-width:0;font-size:13px;line-height:20px;font-weight:500;color:var(--ink)}
      .pj-v>span{min-width:0;overflow:hidden;text-overflow:ellipsis}.pj-cell[data-cell=model] .pj-v{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.pj-cell[data-cell=context] .pj-v{flex:none}.pj-v .pj-lamp{align-self:center}.pj-v small{flex:none;font:400 11px/20px var(--mono);color:var(--faint)}
      .pj-v[data-na]{font-weight:400;color:var(--muted)}.pj-v[data-s=busy]{color:var(--ember)}.pj-v[data-s=ask]{color:var(--fail)}.pj-v[data-hi]{color:var(--warn-ink,var(--warn))}
      .pj-s{flex:0 1 auto;min-width:0;font-size:11px;line-height:20px;color:var(--faint);overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}.pj-s:empty{display:none}
      .pj-s[data-s=run]{color:var(--ember)}.pj-s[data-s=warn]{color:var(--warn-ink,var(--warn))}
      .pj-track{position:relative;flex:1 1 48px;max-width:560px;min-width:32px;height:4px;border-radius:2px;background:var(--sb-well);box-shadow:var(--sb-sunk);overflow:hidden}
      .pj-fill{height:100%;border-radius:2px;background:var(--sb-fg);transform-origin:left;transform:scaleX(0);transition:transform .3s ease-out}.pj-fill[data-run]{background:var(--st-busy)}.pj-fill[data-hi]{background:var(--warn)}
      .pj-mark{position:absolute;top:0;bottom:0;width:2px;margin-left:-1px;background:var(--ink);opacity:.34}.pj-mark[data-k=turn]{opacity:.72}
      .pj-hold{flex:none;display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 24px;font-size:12px;line-height:18px;color:var(--ink);background:var(--sb-tint);box-shadow:inset 0 -1px 0 var(--sb-part)}
      .pj-hold .pj-lamp{flex:none}.pj-hold code{font-family:var(--mono);padding:0 4px;border-radius:2px;background:var(--sb-tint-on)}.pj-hold .btn{margin-left:auto}
      .pj-flow{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:24px 32px 36px;scrollbar-gutter:stable}
      .pj-col{max-width:760px;margin:0 auto;display:flex;flex-direction:column;gap:28px}
      .pj-hello{margin:12vh 0 0;max-width:440px;font-size:13px;line-height:21px;color:var(--faint);text-wrap:pretty}.pj-hello b{display:block;margin-bottom:4px;font-size:15px;line-height:24px;font-weight:500;color:var(--ink)}
      .pj-more{align-self:flex-start;appearance:none;border:0;background:none;padding:2px 0;color:var(--faint);font:400 12px/18px var(--sans);cursor:pointer}.pj-more:hover{color:var(--ink)}
      .pj-day{display:flex;align-items:center;justify-content:center;gap:10px;font:400 11px/16px var(--mono);letter-spacing:.03em;color:var(--faint)}.pj-day:before,.pj-day:after{content:'';flex:1;height:1px;background:var(--pj-rule)}
      /* one task: what was asked on a raised plate on the right, the answer on the page itself on the left, its cost under a hairline */
      .pj-turn{display:flex;flex-direction:column;gap:14px;min-width:0}
      .pj-ask{align-self:flex-end;max-width:84%;min-width:0;display:flex;flex-direction:column;gap:8px;padding:9px 14px 10px;border-radius:8px;background:var(--pj-ask);box-shadow:var(--pj-ask-edge)}
      .pj-ask>div{display:flex;flex-direction:column;gap:6px;min-width:0}.pj-ask>div+div{padding-top:8px;border-top:1px solid var(--pj-rule)}
      .pj-ask .pj-who{justify-content:flex-end}.pj-ask .pj-who b{color:var(--sb-fg2);font-weight:400}.pj-ask .pj-text{color:var(--pj-strong)}
      .pj-who{display:flex;align-items:center;gap:8px;min-height:18px;min-width:0;font-size:12px;line-height:18px;color:var(--dim);white-space:nowrap}
      .pj-who b{font-weight:500;color:var(--ink);overflow:hidden;text-overflow:ellipsis}.pj-who time{flex:none;font:400 11px/18px var(--mono);color:var(--faint)}
      .pj-who .pj-wait{flex:none;font-size:11px;color:var(--faint)}
      .pj-text{font-size:13px;line-height:22px;color:var(--ink);white-space:pre-wrap;word-break:break-word;min-width:0}
      .pj-ans{display:flex;flex-direction:column;gap:8px;min-width:0}
      .pj-hd{display:flex;align-items:center;gap:8px;min-height:24px;min-width:0;font-size:12px;line-height:18px;color:var(--dim);white-space:nowrap}
      .pj-hd b{flex:none;font-size:13px;font-weight:600;color:var(--pj-strong)}.pj-hd time,.pj-hd .pj-dur{flex:none;font:400 11px/18px var(--mono);color:var(--faint);font-variant-numeric:tabular-nums}
      .pj-tag{flex:none;display:inline-flex;align-items:center;gap:6px;font-size:11px;line-height:18px;color:var(--dim)}
      .pj-tag[data-tone=busy]{color:var(--ember)}.pj-tag[data-tone=att]{color:var(--fail)}
      .pj-proc{flex:0 1 auto;min-width:0;display:inline-flex;align-items:center;gap:6px;height:22px;font:400 11px/18px var(--mono);color:var(--faint)}
      .pj-proc span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      button.pj-proc{appearance:none;margin-left:-6px;padding:0 6px;border:0;border-radius:var(--r-ctl);background:none;cursor:pointer;transition:var(--tr-ui)}
      button.pj-proc:hover{color:var(--ink);background:var(--sb-tint)}button.pj-proc:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
      button.pj-proc:before{content:'';flex:none;width:5px;height:5px;margin:0 2px 0 1px;border-right:1.25px solid currentColor;border-bottom:1.25px solid currentColor;transform:rotate(-45deg);transition:transform .15s}
      button.pj-proc[aria-expanded=true]:before{transform:rotate(45deg)}
      .pj-steps{margin:0 0 2px;padding:4px 10px;border-left:1px solid var(--line-hi);display:flex;flex-direction:column;gap:3px;font-size:12px;line-height:18px;color:var(--dim)}
      .pj-steps .pj-tools{font-family:var(--mono);font-size:11px;color:var(--faint);white-space:normal;word-break:break-word}
      .pj-steps .pj-agent{display:grid;grid-template-columns:minmax(0,9.5rem) minmax(0,18rem) 4.5rem auto;justify-content:start;column-gap:10px;font:400 11px/18px var(--mono);color:var(--dim);font-variant-numeric:tabular-nums}
      .pj-steps .pj-agent>span:nth-child(3){text-align:right}.pj-steps .pj-agent b{font:400 12px/18px var(--sans);color:var(--dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.pj-steps .pj-agent i{font-style:normal;color:var(--faint)}.pj-steps .pj-agent i[data-s=cut]{color:var(--dim)}
      .pj-steps .pj-cap2{margin-top:6px;font-size:11px;line-height:16px;color:var(--faint)}
      .pj-st{width:fit-content;max-width:100%;display:grid;grid-template-columns:auto auto minmax(0,max-content) minmax(6em,1fr) auto;column-gap:10px;padding:7px 12px 6px;border-radius:4px;background:var(--pj-block);box-shadow:var(--pj-block-edge);font:400 11px/24px var(--mono);color:var(--dim);font-variant-numeric:tabular-nums}
      .pj-st .pj-now{grid-column:1/-1;display:flex;gap:8px;min-width:0;line-height:19px;white-space:nowrap;overflow:hidden}.pj-st .pj-now>span{min-width:0;overflow:hidden;text-overflow:ellipsis}
      .pj-st .pj-now+span{margin-top:3px}.pj-st .pj-now:not(:last-child){padding-bottom:4px;border-bottom:1px solid var(--pj-rule)}
      .pj-st .pj-now i,.pj-st .pj-now em{flex:none;font-style:normal;color:var(--faint)}
      .pj-st .pj-ld{display:flex;align-self:stretch;--tl:color-mix(in srgb,var(--faint) 70%,transparent)}
      .pj-st .pj-ld i{position:relative;flex:none;width:14px}.pj-st .pj-ld i:last-child{flex:1 0 14px}
      .pj-st .pj-ld i:before,.pj-st .pj-ld i:after{content:'';position:absolute}
      .pj-st .pj-ld i[data-k=pipe]:before,.pj-st .pj-ld i[data-k=mid]:before{left:5px;top:0;bottom:0;border-left:1px solid var(--tl)}
      .pj-st .pj-ld i[data-k=end]:before{left:5px;top:0;height:50%;border-left:1px solid var(--tl)}
      .pj-st .pj-ld i[data-k=mid]:after,.pj-st .pj-ld i[data-k=end]:after{left:5px;right:0;top:50%;border-top:1px solid var(--tl)}
      .pj-st .pj-ld i[data-k=root]:after{left:3px;top:calc(50% - 2.5px);width:5px;height:5px;border-radius:50%;background:var(--dim)}
      .pj-st .pj-ld i[data-k=root][data-down]:before{left:5px;top:calc(50% + 2.5px);bottom:0;border-left:1px solid var(--tl)}
      .pj-st .pj-rl{color:var(--faint)}.pj-st .pj-md2{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .pj-st .pj-tt{font:400 12px/24px var(--sans);color:var(--pj-strong);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .pj-st .pj-tm{color:var(--faint);text-align:right;white-space:nowrap}
      .pj-qbar{display:flex;gap:8px;max-width:100%;padding:5px 9px;border:0;border-radius:5px;background:color-mix(in srgb,var(--ink) 5%,transparent);font:inherit;font-size:12px;line-height:18px;color:var(--dim);text-align:left;cursor:pointer;appearance:none}
      .pj-qbar:hover{background:color-mix(in srgb,var(--ink) 8%,transparent)}.pj-qbar:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
      .pj-qbar:before,.pj-qchip:before{content:'';flex:none;width:2px;align-self:stretch;border-radius:1px;background:var(--sb-fg3)}
      .pj-qbar>span{min-width:0;display:flex;flex-direction:column}.pj-qbar small{font:400 11px/16px var(--mono);color:var(--faint)}
      .pj-qbar>span>span{overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:pre-wrap;word-break:break-word}
      .pj-qchip{display:flex;align-items:flex-start;gap:8px;margin:8px 8px 0;padding:6px 6px 6px 10px;border-radius:6px;background:var(--sb-plate-plain);box-shadow:inset 0 0 0 .5px var(--line-hi);font-size:12px;line-height:18px;color:var(--dim)}
      .pj-qchip>span{flex:1;min-width:0;display:flex;flex-direction:column}.pj-qchip b{font-weight:500;color:var(--ink)}.pj-qchip b time{margin-left:6px;font:400 11px/18px var(--mono);color:var(--faint)}
      .pj-qchip>span>span{color:var(--pj-strong);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .pj-qchip button{appearance:none;flex:none;width:20px;height:20px;padding:0;border:0;border-radius:var(--r-ctl);background:none;color:var(--faint);display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
      .pj-qchip button:hover{color:var(--ink);background:var(--sb-tint)}.pj-qchip .ic{--s:12;margin:0}
      .pj-qf{position:fixed;z-index:40;display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px 0 8px;font-size:12px}.pj-qf .ic{--s:12;margin:0}
      :is(.pj-qf,.pj-qchip,.pj-st .pj-now,.pj-steps)[hidden]{display:none}
      .pj-flash{animation:pj-flash 1.6s ease-out}@keyframes pj-flash{0%,40%{background:color-mix(in srgb,var(--ink) 8%,transparent);box-shadow:0 0 0 6px color-mix(in srgb,var(--ink) 8%,transparent)}100%{background:transparent;box-shadow:0 0 0 6px transparent}}
      @media(prefers-reduced-motion:reduce){.pj-flash{animation:none}}
      .pj-err{font-size:12px;line-height:18px;color:var(--fail);white-space:pre-wrap;word-break:break-word}
      .pj-note{font-size:12px;line-height:18px;color:var(--faint)}
      .pj-ft{display:flex;align-items:center;gap:8px;min-height:22px;min-width:0;margin-top:2px;padding-top:7px;border-top:1px solid var(--pj-rule)}
      .pj-use{flex:1;min-width:0;font:400 11px/16px var(--mono);color:var(--pj-meta);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
      .pj-acts{flex:none;display:inline-flex;gap:2px;margin-left:auto;opacity:0;transition:opacity .12s}.pj-turn:hover .pj-acts,.pj-msg:hover .pj-acts,.pj-acts:focus-within{opacity:1}
      @media(hover:none){.pj-acts{opacity:1}}
      .pj-acts button,.pj-code-h button{appearance:none;flex:none;width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:var(--r-ctl);background:none;color:var(--faint);cursor:pointer;transition:var(--tr-ui)}
      .pj-acts button:hover,.pj-code-h button:hover{color:var(--ink);background:var(--sb-tint)}:is(.pj-acts,.pj-code-h) button:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
      :is(.pj-acts,.pj-code-h) .ic{--s:12;margin:0}
      .pj-sub{display:flex;align-items:baseline;gap:8px;font-size:12px;line-height:18px;color:var(--faint)}.pj-sub time{flex:none;font:400 11px/18px var(--mono)}
      .pj-sub span{min-width:0;white-space:pre-wrap;word-break:break-word}
      .pj-msg{display:flex;flex-direction:column;gap:8px;min-width:0}.pj-msg[data-tone=command] .pj-text{font-family:var(--mono);font-size:12px;color:var(--dim)}
      .pj-msg.note{flex-direction:row;align-items:baseline;justify-content:center;gap:8px;font-size:12px;line-height:18px;color:var(--faint)}.pj-msg.note:before,.pj-msg.note:after{content:'';flex:1;min-width:24px;height:1px;background:var(--pj-rule);align-self:center}.pj-msg.note time{flex:none;font:400 11px/18px var(--mono)}
      .pj-msg.note span{min-width:0;max-width:80%;white-space:pre-wrap;word-break:break-word;text-align:center}
      /* what a message says: paragraphs by spacing, lists that hang, tables with hairlines, code in a sunk well */
      .pj-md{font-size:13px;line-height:22px;color:var(--pj-body);min-width:0;overflow-wrap:anywhere}
      .pj-md[data-empty]{color:var(--faint)}
      .pj-md :where(p,h3,h4,ul,ol,li,blockquote,pre,table){margin:0}.pj-md>*+*{margin-top:10px}
      .pj-md :is(h3,h4){font-weight:600;color:var(--pj-strong);text-wrap:balance}.pj-md h3{font-size:15px;line-height:24px}.pj-md h4{font-size:13px;line-height:21px}
      .pj-md>*+:is(h3,h4){margin-top:16px}.pj-md>:is(h3,h4)+*{margin-top:4px}
      .pj-md strong{font-weight:600;color:var(--pj-strong)}.pj-md del{color:var(--faint)}
      .pj-md :is(ul,ol){padding-left:22px}.pj-md li+li{margin-top:4px}.pj-md li>*+*{margin-top:4px}
      .pj-md li::marker{color:var(--faint);font-variant-numeric:tabular-nums}
      .pj-md li.pj-task{list-style:none;position:relative}
      .pj-chk{position:absolute;left:-17px;top:5px;width:11px;height:11px;border-radius:2px;box-shadow:inset 0 0 0 1.25px var(--sb-fg3)}.pj-chk[data-on]{background:var(--sb-fg2);box-shadow:none}
      .pj-md blockquote{padding:0 0 0 12px;border-left:2px solid var(--line-hi);color:var(--dim)}.pj-md blockquote>*+*{margin-top:6px}
      .pj-md hr{border:0;height:1px;margin:12px 0;background:var(--pj-rule)}
      .pj-md a{color:inherit;text-decoration:underline;text-decoration-color:var(--sb-fg3);text-underline-offset:2px}.pj-md a:hover{text-decoration-color:currentColor}.pj-md a.pj-file:not([data-on]){text-decoration:none}.pj-md a.pj-file[data-on]{cursor:pointer}.pj-md a.pj-file:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:2px}
      .pj-md code{font-family:var(--mono);font-size:12px;padding:1px 5px;border-radius:2px;background:var(--pj-code-bg);color:var(--pj-code-fg);box-shadow:inset 0 0 0 .5px var(--sb-line);overflow-wrap:anywhere}
      .pj-code{max-width:100%;border-radius:4px;background:var(--pj-block);box-shadow:var(--pj-block-edge);overflow:hidden}
      .pj-code-h{display:flex;align-items:center;justify-content:space-between;height:26px;padding:0 2px 0 12px;font:400 10px/16px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--faint)}
      .pj-code pre{padding:0 12px 10px;border:0;border-radius:0;background:none;box-shadow:none;color:var(--pj-code-fg);font:400 12px/18px var(--mono);white-space:pre;overflow:auto;tab-size:2}
      .pj-code pre code{padding:0;background:none;box-shadow:none;font:inherit;overflow-wrap:normal}
      .pj-code.fold:not(.open) pre{max-height:216px;overflow:hidden;-webkit-mask-image:linear-gradient(#000 70%,transparent);mask-image:linear-gradient(#000 70%,transparent)}
      .pj-code-more{appearance:none;display:block;width:100%;height:24px;padding:0;border:0;background:none;box-shadow:inset 0 1px 0 var(--pj-cut);color:var(--faint);font:400 11px/16px var(--sans);cursor:pointer}
      .pj-code-more:hover{color:var(--ink)}
      .pj-tbl{width:fit-content;max-width:100%;overflow-x:auto;border-radius:4px;box-shadow:inset 0 0 0 .5px var(--line-hi)}
      .pj-tbl table{border-collapse:collapse;font-size:12px;line-height:18px}
      .pj-tbl :is(th,td){padding:5px 10px;text-align:left;vertical-align:top;border-bottom:1px solid var(--pj-cut);overflow-wrap:normal;word-break:normal}
      .pj-tbl :is(th,td)+:is(th,td){border-left:1px solid var(--pj-cut)}.pj-tbl tbody tr:last-child td{border-bottom:0}
      .pj-tbl th{font-weight:500;color:var(--dim);background:var(--pj-th);white-space:nowrap}
      .pj-live>:is(p,h3,h4):last-child:after,.pj-live>:is(ul,ol):last-child>li:last-child:after,.pj-live>.pj-code:last-child code:after{content:'';display:inline-block;width:6px;height:13px;margin-left:3px;vertical-align:-2px;border-radius:1px;background:var(--sb-fg3);animation:pj-caret 1.1s steps(2,jump-none) infinite}
      @keyframes pj-caret{to{opacity:.15}}@media(prefers-reduced-motion:reduce){.pj-live :after{animation:none!important}}
      /* back to the end: one round key right over the send key, on its axis, standing just above the box however tall it is; there it is mostly clear of the answers */
      .pj-jump{flex:none;position:relative;width:calc(100% - 64px);max-width:760px;height:0;margin:0 auto;z-index:2}
      .iconbtn.pj-latest{position:absolute;right:4px;bottom:12px;width:32px;height:32px;transition:var(--tr-ui),transform .12s var(--sb-ease),opacity .12s,visibility 0s}
      .pj-latest[data-away]{opacity:0;visibility:hidden;transform:translateY(6px);transition:opacity .12s,transform .12s var(--sb-ease),visibility 0s .12s}
      @media(prefers-reduced-motion:reduce){.iconbtn.pj-latest,.pj-latest[data-away]{transition:none}}
      .pj-warn{flex:none;padding:6px 24px;font-size:12px;line-height:18px;color:var(--faint);box-shadow:inset 0 1px 0 var(--sb-part)}
      /* the box to write in: one plate; what is attached sits above the words, the keys on the line with them */
      .pj-dock{flex:none;background:var(--sb-plate-plain);box-shadow:inset 0 1px 0 var(--sb-part-hi),0 -1px 0 var(--sb-part);padding:12px 32px 10px}
      .pj-in{max-width:760px;margin:0 auto;display:flex;flex-direction:column;border-radius:8px;background:var(--input-bg);box-shadow:var(--sb-sunk);transition:var(--tr-ui)}
      .pj-in:focus-within{box-shadow:var(--sb-sunk),0 0 0 1px var(--sb-fg2)}
      .pj-line{display:flex;align-items:flex-end;gap:6px;padding:6px 6px 6px 12px}
      .pj-in textarea,.pj-in textarea:focus{flex:1;min-width:0;height:auto;min-height:28px;max-height:200px;padding:4px 0;border:0;border-radius:0;background:none;box-shadow:none;outline:0;resize:none;font-size:13px;line-height:20px}
      .pj-in .btn.ikey{flex:none;width:28px;height:28px;padding:0}
      /* what goes with the next message: images as small squares, files as name plates; a thin bar while one uploads */
      .pj-tray{display:flex;flex-wrap:wrap;gap:6px;padding:8px 8px 0}
      .pj-att{position:relative;flex:none;display:flex;align-items:center;gap:8px;height:48px;max-width:220px;padding:0 28px 0 6px;border-radius:6px;background:var(--sb-plate-plain);box-shadow:inset 0 0 0 .5px var(--line-hi);overflow:hidden}
      .pj-att.img{width:48px;padding:0}.pj-att img{display:block;width:100%;height:100%;object-fit:cover}
      .pj-att[data-s=err]{box-shadow:inset 0 0 0 1.25px var(--st-fail);cursor:pointer}.pj-att[data-s=err] img{opacity:.45}
      .pj-att[data-s=up] img{opacity:.6}
      .pj-bar{position:absolute;left:0;right:0;bottom:0;height:2px;background:var(--sb-fg2);transform-origin:left;transition:transform .15s linear}
      .pj-rm{appearance:none;position:absolute;top:4px;right:4px;width:18px;height:18px;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:50%;background:var(--sb-tint-on);color:var(--dim);cursor:pointer}
      .pj-att.img .pj-rm{top:3px;right:3px;background:rgba(0,0,0,.55);color:#fff}.pj-rm:hover{color:var(--ink)}.pj-att.img .pj-rm:hover{color:#fff;background:rgba(0,0,0,.75)}
      .pj-rm .ic{--s:12;margin:0}.pj-rm:focus-visible{outline:2px solid var(--focus);outline-offset:0}
      .pj-ext{flex:none;width:30px;height:34px;display:inline-flex;align-items:center;justify-content:center;border-radius:3px;background:var(--sb-tint);box-shadow:inset 0 0 0 .5px var(--sb-part);font:400 10px/14px var(--mono);letter-spacing:.02em;color:var(--dim);overflow:hidden}
      .pj-fn{min-width:0;display:flex;flex-direction:column;font-size:12px;line-height:16px;color:var(--ink);text-align:left}
      .pj-fn b{font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.pj-fn small{font:400 11px/14px var(--mono);color:var(--faint);white-space:nowrap}
      .pj-att[data-s=err] .pj-fn small{color:var(--fail)}
      .pj-hint{padding:6px 12px 0;font-size:11px;line-height:16px;color:var(--faint);white-space:pre-line}
      .pj-clip{appearance:none;flex:none;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;margin-left:-6px;padding:0;border:0;border-radius:var(--r-ctl);background:none;color:var(--faint);cursor:pointer;transition:var(--tr-ui)}
      .pj-clip:hover{color:var(--ink);background:var(--sb-tint)}.pj-clip:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}.pj-clip:disabled{opacity:.38;cursor:default;background:none}.pj-clip .ic{--s:16;margin:0}
      .pj-drop{position:absolute;inset:8px;z-index:5;display:flex;align-items:center;justify-content:center;border-radius:10px;background:rgba(var(--fg-rgb),.04);box-shadow:inset 0 0 0 1.5px var(--sb-fg3);font-size:13px;line-height:20px;color:var(--dim);pointer-events:none}
      /* files a message carried that are not images: name plates */
      .pj-files{display:flex;flex-wrap:wrap;gap:6px;min-width:0}.pj-ask .pj-files{justify-content:flex-end}
      .pj-fchip{appearance:none;display:inline-flex;align-items:center;gap:8px;height:44px;max-width:240px;padding:0 12px 0 6px;border:0;border-radius:6px;background:var(--sb-plate-plain);box-shadow:inset 0 0 0 .5px var(--line-hi);color:inherit;font:inherit;cursor:pointer}
      .pj-fchip:hover{background:var(--sb-tint)}.pj-fchip:focus-visible{outline:2px solid var(--focus);outline-offset:1px}
      .pj-fchip.gone{cursor:default;opacity:.6}.pj-fchip.gone:hover{background:var(--sb-plate-plain)}
      /* files it sent or its answer names: a plate, a video or audio player in its place once played, and small keys beside it */
      .pj-sentfiles{flex-direction:column;align-items:flex-start}.pj-fone{display:flex;align-items:center;gap:4px;max-width:100%}.pj-fone:has(.pj-player){flex-wrap:wrap}
      .pj-fchip:disabled{cursor:progress;opacity:.7}.pj-play .ic{--s:16;margin:0}
      .pj-player{display:block;flex:0 1 auto;min-width:0;max-width:min(100%,480px);max-height:360px;border-radius:4px;background:var(--pj-block)}audio.pj-player{background:none;width:360px;max-width:100%}
      /* images a message carried: one alone keeps its shape (at most 360 by 280), more in rows of two or three at 3:2, filled by a picture near that shape and holding any other one whole; sunk tiles that keep their size before they load. A picture with a clear background stands on a light check in either theme, so dark words on it stay readable */
      .pj-gal{display:grid;gap:4px;width:fit-content;max-width:100%}.pj-ask .pj-gal{margin-left:auto}
      .pj-gal[data-cols="2"]{grid-template-columns:repeat(2,minmax(0,224px))}.pj-gal[data-cols="3"]{grid-template-columns:repeat(3,minmax(0,168px))}
      .pj-tile{appearance:none;position:relative;display:block;max-width:100%;padding:0;border:0;border-radius:4px;overflow:hidden;background:var(--pj-block);box-shadow:var(--pj-block-edge);color:inherit;font:inherit;cursor:zoom-in}
      .pj-gal[data-cols="1"] .pj-tile{width:240px;height:180px}.pj-gal:not([data-cols="1"]) .pj-tile{aspect-ratio:3/2}
      :is(.pj-tile,.pj-lb-mid,.pj-lb-dot) img{background:repeating-conic-gradient(#dcdcdc 0 25%,#ececec 0 50%) 0 0/16px 16px}
      .pj-tile img{display:block;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity .15s}.pj-tile img[data-on]{opacity:1}.pj-tile img[data-whole]{position:absolute;inset:0;margin:auto;width:auto;height:auto;max-width:100%;max-height:100%}.pj-gal[data-cols="1"] .pj-tile img{object-fit:contain}
      .pj-tile:after{content:'';position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 .5px var(--line-hi);transition:var(--tr-ui);pointer-events:none}.pj-tile:hover:after{box-shadow:inset 0 0 0 1.5px var(--sb-fg2)}
      .pj-tile:focus-visible{outline:2px solid var(--focus);outline-offset:1px}
      .pj-tile .pj-n{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55);color:#f2f2f2;font:500 15px/20px var(--sans)}
      .pj-tile.gone{cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;padding:8px;color:var(--sb-fg2);font-size:11px;line-height:16px;text-align:center}
      .pj-tile.gone u{text-decoration:none;color:var(--ink);box-shadow:inset 0 -1px 0 var(--sb-fg3)}
      .pj-sent{display:flex;flex-direction:column;gap:6px;min-width:0}
      .pj-cap{display:flex;align-items:center;gap:6px;min-width:0;font:400 11px/16px var(--mono);color:var(--sb-fg2)}
      .pj-cap i{flex:none;font-style:normal;padding:0 5px;border-radius:2px;box-shadow:inset 0 0 0 .5px var(--line-hi);font-size:10px;line-height:16px}
      .pj-cap span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      /* an image opened: the console's own bench over the page, in its theme. A plate on top (which one, its name, whose and
         what size; the keys), the picture on the ground, a gutter either side that turns to the one before or after, and a
         plate below with the others. The gutter is the key's target, the cap in it is what moves: a key placed by a
         transform would lose its place to the lift every console key has on hover. */
      .pj-lb{position:fixed;inset:0;z-index:80;display:grid;grid-template:52px minmax(0,1fr) auto/72px minmax(0,1fr) 72px;background:var(--sb-grain),var(--bg);color:var(--ink);outline:0;animation:pj-lb-in .14s var(--sb-ease)}
      @keyframes pj-lb-in{from{opacity:0}}@media(prefers-reduced-motion:reduce){.pj-lb{animation:none}}
      .pj-lb-top{grid-column:1/-1;display:flex;align-items:center;gap:12px;min-width:0;padding:0 24px;background:var(--sb-plate-plain);box-shadow:inset 0 -1px 0 var(--sb-part),0 1px 0 var(--sb-part-hi);z-index:1}
      .pj-lb-top>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .pj-lb-top .pj-lb-n{flex:none;padding:0 6px;border-radius:2px;box-shadow:inset 0 0 0 .5px var(--line-hi);font:400 11px/18px var(--mono);color:var(--dim);font-variant-numeric:tabular-nums}
      .pj-lb-top .pj-lb-name{flex:0 1 auto;font:500 13px/20px var(--sans)}
      .pj-lb-top .pj-lb-meta{flex:0 100 auto;font:400 11px/16px var(--mono);color:var(--dim)}
      .pj-lb-keys{flex:none;margin-left:auto;display:flex;align-items:center;gap:8px}.pj-lb-keys>i{flex:none;width:1px;height:16px;background:var(--line-hi)}
      .pj-lb-zoom{display:flex;align-items:center;height:28px;padding:0 2px;border-radius:999px;background:var(--sb-well);box-shadow:var(--sb-sunk)}
      .pj-lb-zoom .iconbtn{width:24px;height:24px}.pj-lb-zoom .iconbtn .ic{--s:14}
      .pj-lb-pct{appearance:none;width:46px;height:24px;padding:0;border:0;border-radius:4px;background:none;color:var(--dim);font:400 11px/24px var(--mono);font-variant-numeric:tabular-nums;text-align:center;cursor:pointer;transition:var(--tr-ui)}.pj-lb-pct:hover{color:var(--ink)}.pj-lb-pct:disabled{color:var(--sb-off-fg);pointer-events:none}
      .pj-lb-mid{grid-column:1/-1;grid-row:2;position:relative;min-width:0;min-height:0;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none}
      .pj-lb-mid img{position:absolute;left:50%;top:50%;max-width:none;border-radius:3px;box-shadow:0 0 0 .5px var(--line-hi);cursor:zoom-in;-webkit-user-drag:none}
      .pj-lb-mid[data-zoomed] img{cursor:grab;border-radius:0}.pj-lb-mid[data-drag] img{cursor:grabbing}
      .pj-lb-mid:is([data-s=load],[data-s=gone]) img{visibility:hidden}
      .pj-lb-say{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;font-size:13px;line-height:20px;color:var(--dim);pointer-events:none}.pj-lb-say[hidden]{display:none}.pj-lb-say .btn{pointer-events:auto}
      .pj-lb-nav{appearance:none;grid-row:2;z-index:1;display:flex;align-items:center;justify-content:center;padding:0;border:0;background:none;cursor:pointer}.pj-lb-nav.l{grid-column:1}.pj-lb-nav.r{grid-column:3}
      /* closer than it fits, the picture runs under the keys: only the caps take the hand then */
      .pj-lb:has([data-zoomed]) .pj-lb-nav{align-self:center;height:72px}
      .pj-lb-nav .iconbtn{width:36px;height:36px;pointer-events:none}.pj-lb-nav:hover .iconbtn{color:var(--ink);filter:brightness(var(--sb-hover));transform:translateY(-1px);box-shadow:var(--sb-lift-up)}
      .pj-lb-nav:active .iconbtn{transform:scale(.985);filter:none;background:var(--sb-key-down);box-shadow:var(--sb-gap)}
      .pj-lb-nav:focus-visible{outline:0}.pj-lb-nav:focus-visible .iconbtn{outline:2px solid var(--focus);outline-offset:2px}
      .pj-lb-nav:disabled{cursor:default;pointer-events:none}.pj-lb-nav:disabled .iconbtn{color:var(--sb-off-fg);background:var(--sb-key-off);box-shadow:none}
      .pj-lb-bot{grid-column:1/-1;grid-row:3;display:flex;justify-content:center;align-items:center;gap:6px;min-width:0;padding:10px 16px;background:var(--sb-plate-plain);box-shadow:inset 0 1px 0 var(--sb-part-hi),0 -1px 0 var(--sb-part);overflow:hidden}
      .pj-lb-dot{appearance:none;position:relative;flex:none;width:56px;height:42px;padding:0;border:0;border-radius:4px;overflow:hidden;background:var(--sb-well);cursor:pointer}.pj-lb-dot[data-gap]{margin-left:10px}
      .pj-lb-dot img{display:block;width:100%;height:100%;object-fit:cover;opacity:.5;transition:opacity .12s}.pj-lb-dot:is(:hover,[aria-current=true]) img{opacity:1}.pj-lb-dot img:not([src]){visibility:hidden}
      .pj-lb-dot:after{content:'';position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 .5px var(--line-hi)}.pj-lb-dot[aria-current=true]:after{box-shadow:inset 0 0 0 2px var(--ink),inset 0 0 0 3px var(--bg)}
      .pj-lb-dot:focus-visible{outline:2px solid var(--focus);outline-offset:1px}
      .pj-lb[data-one] :is(.pj-lb-nav,.pj-lb-bot){display:none}
      body:has(>.pj-lb) #toast{z-index:90;bottom:84px}
      .pj-foot{max-width:760px;margin:6px auto 0;font-size:11px;line-height:16px;color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      @media(max-width:1000px){.pj-cell[data-cell=session]{display:none}.pj-cell[data-cell=model] .pj-s{display:none}.pjmeta .pj-path{display:none}}
      @media(max-width:860px){
        .pjnav{order:4;flex:1 1 100%;flex-direction:row;align-items:center;gap:6px;margin:0 0 6px}.pjnav-h{padding:0 0 0 2px;gap:4px}.pj-q,.pj-unb{display:none}
        .pj-list{flex:1;flex-direction:row;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}.pj-list::-webkit-scrollbar{display:none}.pj-item{flex:none;max-width:180px}.pj-item .drag{display:none!important}
        .main:has(#project.on) .pbody{display:block;overflow:visible}#project.on{flex:none;height:calc(100dvh - 176px);min-height:420px}
        .pj-strip{height:auto;flex-wrap:wrap}.pj-cell{flex:1 1 50%;height:36px;padding:0 12px}.pj-cell:first-child{padding-left:16px}.pj-cell:last-child{padding-right:16px}.pj-cell[data-cell=context]{order:1;flex:1 1 100%;padding-left:16px;border-left:0;box-shadow:inset 0 1px 0 var(--sb-part)}.pj-cell[data-cell=context] .pj-track{max-width:none}.pj-flow{padding:16px 16px 24px}.pj-dock{padding:10px 16px}.pj-jump{width:calc(100% - 32px)}.pj-ask{max-width:92%}.pj-lb{grid-template-columns:52px minmax(0,1fr) 52px}.pj-lb-nav,.pj-lb-bot{grid-row:3}.pj-lb .pj-lb-nav{align-self:stretch;height:auto}.pj-lb-nav{background:var(--sb-plate-plain);box-shadow:inset 0 1px 0 var(--sb-part-hi),0 -1px 0 var(--sb-part)}.pj-lb-bot{grid-column:2;padding:8px 0}.pj-lb-top{padding:0 12px 0 16px;gap:8px}.pj-lb-top .pj-lb-meta,.pj-lb-zoom,.pj-lb-zoom+i{display:none}.pj-hold,.pj-warn{padding-left:16px;padding-right:16px}
      }
      @media(prefers-reduced-motion:reduce){.pj-lamp[data-s=busy]{animation:none}.pj-fill{transition:none}}`
    document.head.append(css)
  }

  // ── sidebar ──
  function buildNav() {
    navRoot = document.getElementById('pjNav')
    if (!navRoot || navRoot.dataset.built) return
    navRoot.dataset.built = '1'; navRoot.setAttribute('data-i18n-skip', '')
    const head = node('div', 'pjnav-h'), add = node('button', 'iconbtn sm'); add.type = 'button'; add.dataset.pj = 'add'; add.innerHTML = IC.plus
    add.onclick = () => addMenu(add)
    head.append(node('span'), add)
    const search = node('input', 'pj-q'); search.type = 'search'; search.autocomplete = 'off'; search.spellcheck = false; search.dataset.pj = 'q'
    search.oninput = () => { query = search.value; paintNav() }
    const unbound = node('button', 'pj-unb'); unbound.type = 'button'; unbound.dataset.pj = 'unbound'; unbound.onclick = openUnbound
    navRoot.append(head, search, node('div', 'pj-list'), unbound)
  }
  function itemNode(g) {
    const item = node('div', 'pj-item'); item.dataset.pj = g.chatId; item.setAttribute('role', 'listitem')
    const go = node('button', 'pj-go'); go.type = 'button'
    go.append(node('i', 'pj-lamp'), node('span', 'pj-nm'), node('i', 'pj-new'), node('span', 'pj-plat'))
    go.onclick = () => open(g.chatId)
    const grip = node('span', 'drag'); grip.draggable = true; grip.innerHTML = IC.grip
    item.append(go, grip)
    return item
  }
  function paintNav() {
    if (!navRoot) return
    const on = enabled()
    navRoot.hidden = !on
    const app = document.querySelector('.app'); if (app) { if (on) app.dataset.nav = 'projects'; else delete app.dataset.nav }
    if (!on) return
    const [head, search, , unbound] = navRoot.children
    put(head.children[0], tr('项目', 'Projects'))
    const addTip = tr('添加项目', 'Add a project'); head.children[1].title = addTip; head.children[1].setAttribute('aria-label', addTip)
    const all = groups(), filter = !!S.groupsView?.filter
    search.hidden = !filter; search.placeholder = tr('搜索名称或目录', 'Search name or folder'); search.setAttribute('aria-label', search.placeholder)
    if (!filter && query) { query = ''; search.value = '' }
    const q = query.trim().toLowerCase()
    const shown = !q ? all : all.filter(g => [nameOf(g), g.workdir].some(x => String(x || '').toLowerCase().includes(q)))
    const mixed = new Set(all.map(g => g.platform || 'feishu')).size > 1
    const sig = shown.map(g => g.chatId).join('|') + '#' + (q ? 'q' : '')
    if (sig !== listSig || !listNode?.isConnected) {
      // A new list node each time the set or the order changes: the sort engine wires one list once.
      listSig = sig
      const fresh = node('div', 'pj-list'); fresh.setAttribute('role', 'list')
      fresh.append(...shown.map(itemNode))
      if (!shown.length) fresh.append(node('div', 'pj-none'))
      ;(listNode?.isConnected ? listNode : navRoot.children[2]).replaceWith(fresh); listNode = fresh
      if (!q && shown.length > 1 && typeof makeSortable === 'function') {
        fresh.dataset.sort = '1'
        makeSortable(fresh, { item: '.pj-item', key: c => c.dataset.pj,
          save: order => api('/api/groups/order', 'POST', { order }).then(r => { S = r; listSig = ''; return r }) })
      }
    }
    const empty = listNode.querySelector('.pj-none')
    if (empty) put(empty, all.length ? tr('没有匹配的项目', 'No project matches') : tr('还没有项目，点上面的加号添加', 'No projects yet: add one with the plus above'))
    for (const item of listNode.querySelectorAll('.pj-item')) {
      const g = groupOf(item.dataset.pj); if (!g) continue
      const v = viewOf(g.chatId), go = item.children[0], [lamp, name, fresh, plat] = go.children
      lamp.dataset.s = lampOf(v, g); put(name, nameOf(g))
      fresh.hidden = !unread.has(g.chatId)
      const platform = g.platform || 'feishu'
      html(plat, !mixed ? '' : platform === 'local' ? IC.monitor : PLATFORM[platform] ? platLogo(platform) : '')
      const current = g.chatId === selected && pageOn()
      item.classList.toggle('on', current); if (current) go.setAttribute('aria-current', 'page'); else go.removeAttribute('aria-current')
      const state = v ? (v.status === 'busy' && PHASE[v.phase] ? word(PHASE, v.phase) : word(STATUS, v.status)) : ''
      go.title = [nameOf(g) + (state ? ' · ' + state : ''), modelText(g), word(ACCESS, v?.access), typeof tildePath === 'function' ? tildePath(g.workdir) : g.workdir].filter(Boolean).join('\n')
    }
    const rows = typeof unbRows === 'function' ? unbRows() : []
    unbound.hidden = !rows.length
    // A hidden lamp still counts for the page's one-signal-colour rules: none is left behind.
    if (!rows.length) html(unbound, '')
    else html(unbound, '<i class="pj-lamp" data-s="ask"></i>' + esc(tr(rows.length + ' 个会话还没连接项目', rows.length === 1 ? '1 conversation has no project' : rows.length + ' conversations have no project')))
  }
  function closeMenu() { document.querySelector('.pj-menu')?.remove(); document.removeEventListener('pointerdown', menuAway, true); document.removeEventListener('keydown', menuKey, true) }
  function menuAway(e) { if (!e.target.closest?.('.pj-menu')) closeMenu() }
  function menuKey(e) { if (e.key === 'Escape') closeMenu() }
  // The plus: a group or channel of a connected platform, or a conversation on this machine.
  function addMenu(anchor) {
    closeMenu()
    const platforms = S?.platforms || {}, anyPlatform = Object.values(platforms).some(Boolean), local = !!S?.runtimeCapabilities?.localChat
    const choices = []
    if (anyPlatform) choices.push(['chats', tr('添加群项目', 'Add a group project'), () => openBind()])
    if (local) choices.push(['monitor', tr('新建本机对话', 'New local conversation'), () => lcOpenNew()])
    if (!choices.length) { openBind(); return }
    if (choices.length === 1 || !anchor) { choices[0][2](); return }
    const menu = node('div', 'pj-menu'); menu.setAttribute('role', 'menu'); menu.setAttribute('data-i18n-skip', '')
    for (const [icon, label, run] of choices) {
      const b = node('button'); b.type = 'button'; b.setAttribute('role', 'menuitem'); b.innerHTML = IC[icon]; b.append(node('span', '', label))
      b.onclick = () => { closeMenu(); run() }; menu.append(b)
    }
    document.body.append(menu)
    const r = anchor.getBoundingClientRect()
    menu.style.left = Math.max(8, Math.min(r.left, innerWidth - menu.offsetWidth - 8)) + 'px'; menu.style.top = r.bottom + 4 + 'px'
    menu.querySelector('button').focus()
    document.addEventListener('pointerdown', menuAway, true); document.addEventListener('keydown', menuKey, true)
  }
  // Conversations people used that have no project yet: the same list and keys as before, in a dialog.
  function openUnbound() {
    const modal = document.getElementById('modal'); if (!modal || typeof unbPaint !== 'function') return
    modal.className = 'modal'
    modal.innerHTML = '<div id="unbBox"></div><div class="mfoot"><button type="button" class="btn" id="pjUnbClose">' + IC.x + '<span>关闭</span></button></div>'
    document.getElementById('modalBg').classList.add('show')
    document.getElementById('pjUnbClose').onclick = closeModal
    unbPaint()
  }

  // ── overview: the projects at a glance ──
  // One row per project: what it is doing, which model it runs, how full its
  // context is, what it may touch and when it next runs by itself. A row opens
  // the project's page; the run keys live there.
  function buildTable() {
    if (table) return
    const root = node('div', 'card pj-ov'); root.setAttribute('data-i18n-skip', '')
    const head = node('div', 'pj-ov-h'), add = node('button', 'iconbtn sm'); add.type = 'button'; add.innerHTML = IC.plus; add.onclick = () => addMenu(add)
    head.append(node('b'), node('span'), add)
    const th = node('div', 'pj-row pj-th'); for (let i = 0; i < 6; i++) th.append(node('span'))
    const body = node('div'); body.setAttribute('role', 'list')
    root.append(head, th, body)
    table = { root, head, th, body }
  }
  function rowNode(g) {
    const row = node('button', 'pj-row'); row.type = 'button'; row.dataset.pj = g.chatId; row.setAttribute('role', 'listitem')
    const name = node('span', 'pj-c-name'); name.append(node('i', 'pj-lamp'), node('span'), node('span', 'pj-plat'))
    const ctx = node('span', 'pj-c-ctx'), track = node('span', 'pj-track'); track.append(node('span', 'pj-fill')); track.firstChild.style.display = 'block'; ctx.append(track, node('b'))
    row.append(name, node('span', 'pj-c-state'), node('span', 'pj-c-model'), ctx, node('span', 'pj-c-access'), node('span', 'pj-c-sched'))
    row.onclick = () => open(g.chatId)
    return row
  }
  function paintTable() {
    if (!table?.root.isConnected || !enabled()) return
    const all = groups()
    const sig = all.map(g => g.chatId).join('|')
    if (sig !== tableSig) { tableSig = sig; table.body.replaceChildren(...(all.length ? all.map(rowNode) : [node('div', 'pj-ov-none')])) }
    const [title, sum, add] = table.head.children
    put(title, tr('项目', 'Projects'))
    const count = code => all.filter(g => lampOf(viewOf(g.chatId), g) === code).length, busy = count('busy'), ask = count('ask')
    put(sum, !all.length ? '' : [tr(all.length + ' 个', String(all.length)), busy ? tr(busy + ' 个处理中', busy + ' working') : '', ask ? tr(ask + ' 个等你处理', ask + ' need you') : ''].filter(Boolean).join(' · '))
    const addTip = tr('添加项目', 'Add a project'); add.title = addTip; add.setAttribute('aria-label', addTip)
    ;[tr('项目', 'Project'), tr('状态', 'Status'), tr('模型', 'Model'), tr('上下文', 'Context'), tr('权限', 'Access'), tr('定时任务', 'Scheduled')].forEach((label, i) => put(table.th.children[i], label))
    table.th.hidden = !all.length
    const none = table.body.querySelector('.pj-ov-none')
    if (none) put(none, tr('还没有项目。点右上角的加号，把一个群或一个本机目录交给 SintBot。', 'No projects yet. Use the plus to hand SintBot a group or a folder on this computer.'))
    for (const row of table.body.querySelectorAll('.pj-row')) {
      const g = groupOf(row.dataset.pj); if (!g) continue
      const v = viewOf(g.chatId), lv = liveOf(g.chatId), [name, state, model, ctx, access, sched] = row.children
      const lamp = lampOf(v, g), platform = g.platform || 'feishu'
      name.children[0].dataset.s = lamp; put(name.children[1], nameOf(g))
      html(name.children[2], platform === 'local' ? IC.monitor : PLATFORM[platform] ? platLogo(platform) : '')
      name.children[2].title = word(PLATFORM, platform)
      const status = v?.status || 'off', label = status === 'busy' && PHASE[v.phase] ? word(PHASE, v.phase) : word(STATUS, status)
      const since = status === 'busy' && v.phase === 'run' && lv.sinceMs > 0 ? Date.now() - lv.sinceMs : 0
      state.dataset.s = lamp
      const stateSig = [label, since ? 'r' : '', v?.queued || 0, langOf()].join('|')
      if (state.dataset.sig !== stateSig) {
        state.dataset.sig = stateSig; state.replaceChildren(document.createTextNode(label))
        if (since) { const t = node('span'); t.dataset.since = String(since); t.textContent = clock(lv.sinceMs); state.append(' ', t) }
        if (v?.queued > 0) state.append(' · ' + tr('排队 ' + v.queued, v.queued + ' queued'))
      } else if (since) { const t = state.querySelector('[data-since]'); if (t && Math.abs(Number(t.dataset.since) - since) > 4000) t.dataset.since = String(since) }
      const b = g.brain || {}
      if (v?.modelMissing) { html(model, esc((b.provider || '') + ' · ' + tr('型号未选', 'No model chosen'))); model.setAttribute('data-na', '') }
      else { html(model, esc(modelText(g) || tr('执行器默认型号', 'Executor default')) + (b.effort ? ' <small>' + esc(b.effort) + '</small>' : '')); model.removeAttribute('data-na') }
      model.title = model.textContent
      const used = lv.context?.usedTokens, windowTokens = lv.context?.windowTokens > 0 ? lv.context.windowTokens : g.contextWindow > 0 ? g.contextWindow : 0
      const percent = used != null && windowTokens ? Math.round(used / windowTokens * 100) : null, hi = percent != null && percent >= 85
      ctx.toggleAttribute('data-na', percent == null)
      const fill = ctx.firstChild.firstChild; fill.style.transform = 'scaleX(' + (percent == null ? 0 : Math.max(0, Math.min(100, percent)) / 100) + ')'; fill.toggleAttribute('data-hi', hi)
      put(ctx.children[1], percent != null ? percent + '%' : used != null ? num(used) : '—'); ctx.children[1].toggleAttribute('data-hi', hi)
      ctx.title = used != null ? num(used) + (windowTokens ? ' / ' + num(windowTokens) : '') : ''
      put(access, word(ACCESS, v?.access) || '—'); access.toggleAttribute('data-risk', !!v?.accessRisk)
      const plan = S.scheduleSummary?.[g.chatId], when = plan?.count > 0 && plan.nextRun && typeof gvSchedWhen === 'function' ? gvSchedWhen(plan.nextRun, plan.tz) : ''
      put(sched, plan?.count > 0 ? tr(plan.count + ' 个', String(plan.count)) + (when ? ' · ' + tr('下次 ', 'next ') + when : '') : '—')
      row.title = [nameOf(g), typeof tildePath === 'function' ? tildePath(g.workdir) : g.workdir].filter(Boolean).join('\n')
    }
  }
  function mountOverview() {
    const target = document.getElementById('ovProjects'); if (!target || !enabled()) return
    style(); buildTable()
    if (table.root.parentNode !== target) target.append(table.root)
    paintTable()
  }

  // ── page ──
  function buildPage() {
    const host = document.getElementById('project')
    if (!host || page) return
    host.setAttribute('data-i18n-skip', '')
    const root = node('div', 'pj')
    const strip = node('div', 'pj-strip')
    const cell = (name, tag = 'div') => { const c = node(tag, 'pj-cell'); if (tag === 'button') c.type = 'button'; c.dataset.cell = name; c.append(node('span', 'pj-k'), node('span', 'pj-v'), node('span', 'pj-s')); strip.append(c); return c }
    // model last: the context cell takes the room left over
    const cells = { status: cell('status'), context: cell('context'), session: cell('session'), model: cell('model', 'button') }
    const track = node('div', 'pj-track'); track.append(node('div', 'pj-fill')); cells.context.insertBefore(track, cells.context.children[2])
    cells.model.onclick = () => { if (selected && typeof gpOpen === 'function') gpOpen(selected, cells.model) }
    const hold = node('div', 'pj-hold'); hold.hidden = true; hold.setAttribute('role', 'status')
    const flow = node('div', 'pj-flow'); flow.setAttribute('aria-live', 'polite')
    const col = node('div', 'pj-col'); flow.append(col)
    const jump = node('div', 'pj-jump'), latest = node('button', 'iconbtn pj-latest'); latest.type = 'button'; latest.innerHTML = IC.down; latest.dataset.away = ''; jump.append(latest)
    // A short way glides; a long one goes at once, past images not read yet.
    latest.onclick = () => {
      const near = flow.scrollHeight - flow.scrollTop < 3 * flow.clientHeight && !matchMedia('(prefers-reduced-motion: reduce)').matches
      flow.scrollTo({ top: flow.scrollHeight, behavior: near ? 'smooth' : 'auto' })
    }
    const warn = node('div', 'pj-warn'); warn.hidden = true; warn.setAttribute('role', 'status')
    const dock = node('div', 'pj-dock'), box = node('div', 'pj-in'), input = node('textarea'), send = node('button', 'btn primary ikey')
    input.rows = 1; send.type = 'button'; send.innerHTML = IC.send
    // What goes with the next message: picked, pasted or dropped on the page.
    const tray = node('div', 'pj-tray'), hint = node('div', 'pj-hint'), clip = node('button', 'pj-clip'), picker = node('input')
    const qchip = node('div', 'pj-qchip'); qchip.hidden = true
    tray.hidden = true; hint.hidden = true
    clip.type = 'button'; clip.innerHTML = IC.paperclip; picker.type = 'file'; picker.multiple = true; picker.hidden = true
    clip.onclick = () => picker.click()
    picker.onchange = () => { addFiles([...picker.files]); picker.value = '' }
    const line = node('div', 'pj-line'); line.append(clip, input, send, picker)
    box.append(qchip, tray, hint, line); dock.append(box, node('div', 'pj-foot'))
    const drop = node('div', 'pj-drop'); drop.hidden = true
    root.append(strip, hold, flow, jump, warn, dock, drop); host.replaceChildren(root)
    // A screenshot or a copied file pasted in goes with the message; pasted words stay words.
    input.addEventListener('paste', e => {
      const files = [...(e.clipboardData?.files || [])]
      if (!files.length || !filesOn() || input.disabled) return
      const words = (e.clipboardData.getData('text/plain') || '').trim()
      // A copied file brings its name along as text; text of its own (a copied table, say) wins.
      if (words && !files.some(f => words === f.name || words.split(/\r?\n/).includes(f.name))) return
      e.preventDefault(); addFiles(files)
    })
    // Files dropped anywhere on the page.
    let depth = 0
    const carriesFiles = e => [...(e.dataTransfer?.types || [])].includes('Files')
    root.addEventListener('dragenter', e => { if (!carriesFiles(e) || !filesOn() || input.disabled) return; e.preventDefault(); depth++; drop.hidden = false; put(drop, tr('松开即可添加到这条消息', 'Drop to add to this message')) })
    root.addEventListener('dragover', e => {
      if (!carriesFiles(e)) return
      // Where the page cannot take them the browser would open the file in place of the console: refused instead.
      e.preventDefault(); e.dataTransfer.dropEffect = drop.hidden ? 'none' : 'copy'
    })
    root.addEventListener('dragleave', () => { if (depth > 0 && --depth === 0) drop.hidden = true })
    root.addEventListener('drop', e => { if (carriesFiles(e)) e.preventDefault(); if (drop.hidden) return; depth = 0; drop.hidden = true; addFiles([...(e.dataTransfer?.files || [])]) })
    // Anywhere else in the console a dropped file is refused too, so the console stays open.
    if (!document.documentElement.dataset.pjDrop) {
      document.documentElement.dataset.pjDrop = '1'
      for (const type of ['dragover', 'drop']) document.addEventListener(type, e => { if (carriesFiles(e)) e.preventDefault() })
    }
    const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(200, Math.max(28, input.scrollHeight)) + 'px' }
    input.addEventListener('input', () => { grow(); if (selected) drafts.set(selected, input.value) })
    // Enter while the input method is composing confirms a candidate; it is not a send.
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); void submit() } })
    send.onclick = () => void submit()
    flow.addEventListener('click', e => {
      const key = e.target.closest?.('[data-act]'), code = key?.closest('.pj-code')
      if (!code) return
      if (key.dataset.act === 'copy') copyText(code.querySelector('code')?.textContent || '')
      else if (key.dataset.act === 'unfold') { code.classList.toggle('open'); dress(code) }
    })
    flow.addEventListener('scroll', () => {
      const away = flow.scrollHeight - flow.scrollTop - flow.clientHeight
      latest.toggleAttribute('data-away', away < 400)
      const st = selected && chats.get(selected)
      if (st && st.before && !st.older && flow.scrollTop < 80) void loadOlder(selected)
    }, { passive: true })
    // header pieces: title, meta, keys
    const title = document.querySelector('.ptitle>[data-for="project"]')
    const meta = document.getElementById('pjMeta')
    const keys = node('span', 'pj-keys'); keys.dataset.for = 'project'; keys.setAttribute('data-i18n-skip', '')
    document.getElementById('pSlot')?.append(keys)
    page = { root, cells, track, hold, flow, col, latest, warn, input, send, tray, hint, clip, qchip, foot: dock.children[1], title, meta, keys, grow, keySig: '' }
    // Words chosen in a message: offered for quoting once the choice settles; gone on a scroll.
    let offer = null
    document.addEventListener('selectionchange', () => { clearTimeout(offer); offer = setTimeout(offerQuote, 180) })
    flow.addEventListener('scroll', hideQuoteKey, { passive: true })
    // A running task's clock walks every second; the service's heartbeat comes every few.
    setInterval(() => {
      if (document.hidden) return
      for (const n of document.querySelectorAll(':is(#project.on,#overview.on,.phead) [data-since]')) put(n, clock(Date.now() - Number(n.dataset.since)))
      for (const n of document.querySelectorAll('#project.on .pj-st [data-alive]')) paintQuiet(n)
    }, 1000)
  }

  function paintHead() {
    if (!page) return
    const g = groupOf(selected); if (!g) return
    const v = viewOf(selected), lv = liveOf(selected), name = nameOf(g)
    // title: lamp and name
    if (page.title) html(page.title, '<i class="pj-lamp" data-s="' + lampOf(v, g) + '"></i><span>' + esc(name) + '</span>')
    if (page.meta) {
      const path = typeof tildePath === 'function' ? tildePath(g.workdir) : g.workdir || ''
      html(page.meta, '<span class="pj-badge">' + esc(word(PLATFORM, g.platform || 'feishu')) + '</span>' +
        (v && ACCESS[v.access] ? '<span class="pj-badge"' + (v.accessRisk ? ' data-risk' : '') + ' title="' + esc(v.accessRisk ? tr('完全访问：可以读写这台电脑上的文件', 'Full access: may read and change files on this computer') : '') + '">' + esc(word(ACCESS, v.access)) + '</span>' : '') +
        '<span class="pj-path" title="' + esc(g.workdir || '') + '">' + esc(path) + '</span>' + (v?.dirMissing ? '<span class="pj-bad">' + esc(tr('目录不存在', 'Folder missing')) + '</span>' : ''))
    }
    // run keys, as the view gives them
    const controls = ['fresh', 'pause', 'stop'].map(id => control(v, id)).filter(c => c && KEY[c.kind])
    const sig = JSON.stringify([selected, controls, v?.accent, lv.sayBlocked, langOf()])
    if (sig !== page.keySig) {
      page.keySig = sig
      page.keys.replaceChildren()
      for (const c of controls) {
        const why = c.on ? '' : word(WHY, c.why), tip = word(KEY, c.kind) + (why ? tr('（', ' (') + why + tr('）', ')') : '')
        if (c.id === 'stop') page.keys.append(node('span', 'pj-div'))
        const b = node('button', 'iconbtn' + (v?.accent && c.kind === v.accent ? ' live' : '')); b.type = 'button'; b.innerHTML = IC[KEY_ICON[c.kind]]
        b.title = tip; b.setAttribute('aria-label', tip); if (!c.on) b.setAttribute('aria-disabled', 'true')
        b.onclick = () => { if (typeof gvKey === 'function') void gvKey(selected, c.id, b) }
        page.keys.append(b)
      }
      page.keys.append(node('span', 'pj-div'))
      const gear = node('button', 'iconbtn'); gear.type = 'button'; gear.innerHTML = IC.settings
      const tip = tr('设置：模型、权限、定时任务', 'Settings: model, access, scheduled tasks'); gear.title = tip; gear.setAttribute('aria-label', tip)
      gear.onclick = () => { if (typeof gpOpen === 'function') gpOpen(selected, gear) }
      page.keys.append(gear)
    }
    // status
    const [sk, sv, ss] = page.cells.status.children
    put(sk, tr('状态', 'Status'))
    const status = v?.status || 'off', lampState = lampOf(v, g)
    const label = status === 'busy' && PHASE[v.phase] ? word(PHASE, v.phase) : word(STATUS, status)
    // Lamp and state only: the running task's own line keeps its clock.
    const stateSig = [lampState, label, langOf()].join('|')
    if (sv.dataset.sig !== stateSig) {
      sv.dataset.sig = stateSig; sv.dataset.s = lampState
      sv.replaceChildren(Object.assign(node('i', 'pj-lamp'), {}), node('span', '', label))
      sv.firstChild.dataset.s = lampState
    }
    put(ss, v?.queued > 0 ? tr('排队 ' + v.queued + ' 条', v.queued + ' queued') : '')
    page.cells.status.title = status === 'paused' ? tr('已暂停：不处理新消息，配置和会话保留', 'Paused: new messages wait; settings and session are kept')
      : status === 'off' ? tr('服务没在运行', 'The service is not running')
      : status === 'fault' ? tr('服务没能打开这个项目', 'The service could not open this project') : ''
    // model
    const [mk, mv, ms] = page.cells.model.children
    put(mk, tr('模型', 'Model'))
    const b = g.brain || {}
    if (v?.modelMissing) { put(mv, (b.provider || '') + ' · ' + tr('型号未选', 'No model chosen')); mv.setAttribute('data-na', '') }
    else { put(mv, modelText(g) || tr('执行器默认型号', 'Executor default')); mv.removeAttribute('data-na') }
    const pending = g.pendingBrain
    const pendText = pending ? [pending.provider !== b.provider ? pending.provider : '', pending.model ? (typeof modelName === 'function' ? modelName(pending.model) : '') || pending.model : '', pending.effort].filter(Boolean).join(' · ') : ''
    put(ms, pending ? tr('下个任务起：', 'From the next task: ') + (pendText || pending.provider)
      : [b.effort || '', b.speed === 'fast' ? 'Fast' : ''].filter(Boolean).join(' · '))
    page.cells.model.title = tr('思考深度 ', 'Reasoning ') + (b.effort || tr('默认', 'default')) + '\n' + tr('点这里打开设置，改模型和思考深度', 'Click to open settings and change the model and reasoning')
    // context, as the service measured it; the two lines and the last tidy come from the service's view
    const [ck, cv, , cs] = page.cells.context.children
    put(ck, tr('上下文', 'Context'))
    const ctx = lv.context, used = ctx?.usedTokens, windowTokens = ctx?.windowTokens > 0 ? ctx.windowTokens : g.contextWindow > 0 ? g.contextWindow : 0
    const valid = used != null, percent = valid && windowTokens ? Math.round(used / windowTokens * 100) : null, hi = percent != null && percent >= 85
    if (percent != null) html(cv, '<span>' + percent + '%</span><small>' + esc(num(used) + ' / ' + num(windowTokens)) + '</small>')
    else if (valid) html(cv, '<span>' + esc(num(used)) + '</span><small>' + esc(tr('容量未知', 'window unknown')) + '</small>')
    else html(cv, '<span>' + esc(ctx?.quality === 'compacted' ? tr('压缩后待上报', 'Awaiting usage after compaction') : !lv.sessionId && !lv.busy ? tr('未开始', 'No session yet') : tr('待上报', 'Awaiting usage')) + '</span>')
    cv.toggleAttribute('data-na', !valid); cv.toggleAttribute('data-hi', hi)
    const fill = page.track.firstChild
    fill.style.transform = 'scaleX(' + (percent == null ? 0 : Math.max(0, Math.min(100, percent)) / 100) + ')'
    fill.toggleAttribute('data-hi', hi); fill.toggleAttribute('data-run', !hi && status === 'busy')
    const cmp = lv.compaction || null, marks = cmp && windowTokens ? (cmp.marks || []).filter(m => m.tokens < windowTokens) : []
    const markSig = marks.map(m => m.kind + ':' + (m.tokens / windowTokens * 100).toFixed(2)).join('|')
    if (page.track.dataset.marks !== markSig) {
      page.track.dataset.marks = markSig
      page.track.querySelectorAll('.pj-mark').forEach(m => m.remove())
      for (const m of marks) { const tick = node('i', 'pj-mark'); tick.dataset.k = m.kind; tick.style.left = (m.tokens / windowTokens * 100).toFixed(2) + '%'; page.track.append(tick) }
    }
    const last = cmp?.last, at = last?.at ? ' ' + stamp(last.at) : ''
    // On the line: only a tidy under way or one that went wrong; the last good one is in the tooltip.
    const tidied = last?.code === 'compacted' ? tr('上次整理', 'Last tidied') + at + (last.pre && last.post ? ' · ' + num(last.pre) + ' → ' + num(last.post) : '') : ''
    put(cs, cmp?.state === 'holding' ? tr('正在整理，新消息等它完成', 'Tidying; new messages wait')
      : cmp?.state === 'compacting' ? tr('正在整理', 'Tidying')
      : last?.code === 'interrupted' ? tr('上次整理被打断', 'Last tidy was interrupted') + at
      : last?.code === 'failed' ? tr('上次整理没成功', 'Last tidy failed') + at : '')
    if (cmp?.state) cs.dataset.s = 'run'; else if (last && last.code !== 'compacted') cs.dataset.s = 'warn'; else delete cs.dataset.s
    const quality = ctx?.quality === 'reported' ? tr('最新上报', 'latest report') : ctx?.quality === 'historical' ? tr('历史采样', 'historical sample') : tr('上次上报', 'last report')
    const lines = marks.map(m => m.kind === 'idle' ? tr('整理线 ', 'Tidy line ') + num(m.tokens) + tr('（一轮结束后空闲时整理）', ' (tidied after a turn, while idle)')
      : tr('压缩线 ', 'Compaction line ') + num(m.tokens) + tr('（到了就在任务中途压缩）', ' (compacted mid-task once reached)'))
    page.cells.context.title = [ctx ? quality + (ctx.measuredAt ? ' · ' + stamp(ctx.measuredAt) : '') : '', tidied, ...lines].filter(Boolean).join('\n')
    // this session's running total
    const [nk, nv, ns] = page.cells.session.children, session = chats.get(selected)?.session
    put(nk, tr('本段对话', 'This session'))
    const turns = session && Number.isFinite(session.turns) ? session.turns : null
    put(nv, turns == null ? '—' : tr(turns + ' 轮', turns + (turns === 1 ? ' turn' : ' turns'))); nv.toggleAttribute('data-na', turns == null)
    put(ns, session && (session.in || session.out) ? '↑' + num(session.in || 0) + ' ↓' + num(session.out || 0) : '')
    page.cells.session.title = tr('从上一次「新对话」算起的轮数和用量', 'Turns and tokens since the last new conversation')
    // on hold: the last task's outcome is unknown
    const held = status === 'held'
    page.hold.hidden = !held
    if (!held) html(page.hold, '')
    if (held) {
      const noun = word(NOUN, v.noun) || word(NOUN, 'group'), canSeal = !!S.runtimeCapabilities?.sealHeld
      html(page.hold, '<i class="pj-lamp" data-s="ask"></i><span>' + esc(tr('上一个任务结果不明，已暂停处理。', 'The last task’s outcome is unknown; this project is on hold.')) + '</span>' +
        (v.resumeCommand ? '<span>' + esc(tr('在' + noun + '里发', 'Send')) + ' <code>' + esc(v.resumeCommand) + '</code> ' + esc(tr('即可恢复' + (canSeal ? '，或者' : '。'), en() ? 'in the ' + noun + ' to resume' + (canSeal ? ', or' : '.') : '')) + '</span>' : '') +
        (lv.sealError ? '<span class="pj-bad" title="' + esc(lv.sealError) + '">' + esc(tr('上次封存没有完成', 'The last seal did not finish')) + '</span>' : '') +
        (canSeal ? '<button type="button" class="btn sm primary" data-pj="seal">' + esc(tr('封存并继续', 'Seal and continue')) + '</button>' : ''))
      const seal = page.hold.querySelector('[data-pj=seal]'); if (seal) seal.onclick = () => sealHeldGroup(selected, name)
    }
    paintDock(g, v, lv)
  }

  function paintDock(g, v, lv) {
    const say = control(v, 'say'), local = g.platform === 'local'
    const blocked = !say || !say.on
    const why = !say ? word(WHY, 'off') : say.on ? '' : say.why === 'blocked' ? (word(SAY_BLOCKED, lv.sayBlocked) || word(WHY, 'blocked')) : say.why === 'paused' ? word(SAY_BLOCKED, 'paused') : say.why === 'held' ? word(SAY_BLOCKED, 'held') : word(WHY, say.why)
    const st = chats.get(selected)
    page.input.disabled = blocked
    page.input.placeholder = blocked ? why : v?.status === 'busy' ? tr('补充一句…', 'Add to the task…') : tr('交代一件事…', 'Ask for something…')
    page.send.disabled = blocked || !!st?.sending || trayOf(selected).some(item => item.state === 'up')
    const sendTip = tr('发送', 'Send'); page.send.title = sendTip; page.send.setAttribute('aria-label', sendTip)
    const clipTip = tr('添加图片或文件（也可以粘贴截图、拖进来）', 'Add images or files (or paste a screenshot, or drop them here)')
    page.clip.title = clipTip; page.clip.setAttribute('aria-label', clipTip); page.clip.hidden = !filesOn(); page.clip.disabled = blocked
    paintTray()
    const noun = word(NOUN, v?.noun) || word(NOUN, 'group')
    put(page.foot, local
      ? tr('Enter 发送 · /help 看命令', 'Enter to send · /help lists the commands')
      : tr('以管理员身份发进' + noun + ' · Enter 发送', 'Sent to the ' + noun + ' as the administrator · Enter to send'))
    paintQuote()
  }

  // ── conversation ──
  const keyOf = b => b.type + ':' + b.id
  // What the service said, in the page's language (its sentences are in the console's dictionary).
  const said = e => { const text = e?.message || String(e); return typeof trText === 'function' ? trText(text) : text }
  function whoLine(name, ts, extra) {
    const line = node('div', 'pj-who'); line.append(node('b', '', name))
    if (ts) line.append(node('time', '', stamp(ts)))
    if (extra) line.append(...[].concat(extra))
    return line
  }
  function tagNode(b) {
    if (!b.tag || !TAG[b.tag]) return null
    const tag = node('span', 'pj-tag'); tag.dataset.tone = b.tone
    const lamp = node('i', 'pj-lamp'); // A task that failed is not waiting for anyone: its ring is not the sidebar's "needs you" lamp.
    lamp.dataset.s = b.tone === 'busy' ? 'busy' : b.tone === 'att' ? 'bad' : b.tone === 'ok' ? 'idle' : 'off'
    tag.append(lamp, node('span', '', word(TAG, b.tag)))
    return tag
  }
  function copyText(text) {
    const told = ok => toast(ok ? tr('已复制', 'Copied') : tr('复制失败，手动选中后复制', 'Could not copy; select the text and copy it'), ok ? 'ok' : 'err')
    // A console opened over plain http on the local network has no clipboard API: select and copy instead.
    const byHand = () => { const t = node('textarea'); t.value = text; t.style.cssText = 'position:fixed;left:0;top:0;opacity:0'; document.body.append(t); t.select(); let ok = false; try { ok = document.execCommand('copy') } catch {} t.remove(); told(ok) }
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(() => told(true), byHand); else byHand()
  }
  // The words on the keys inside a drawn message: the markup itself carries none.
  function dress(el) {
    for (const key of el.matches?.('[data-act]') ? [el] : el.querySelectorAll('[data-act]')) {
      if (key.dataset.act === 'copy') { const tip = tr('复制代码', 'Copy code'); key.innerHTML = IC.copy; key.title = tip; key.setAttribute('aria-label', tip) }
      else if (key.dataset.act === 'unfold') key.textContent = key.closest('.pj-code')?.classList.contains('open') ? tr('收起', 'Show less') : tr('展开全部 ' + key.dataset.n + ' 行', 'Show all ' + key.dataset.n + ' lines')
    }
  }
  // One child per block of the text. A block whose markup did not change is
  // left as it is, so a text that is still arriving redraws only its end.
  function markdown(source, box) {
    box ||= node('div', 'pj-md')
    const parts = pjMarkdown.blocks(source)
    parts.forEach((part, i) => {
      const cur = box.children[i]
      if (cur && cur._src === part.html) return
      const holder = document.createElement('template'); holder.innerHTML = part.html
      const el = holder.content.firstElementChild; if (!el) return
      el._src = part.html
      if (cur?.classList.contains('open')) el.classList.add('open')
      dress(el)
      if (cur) cur.replaceWith(el); else box.append(el)
    })
    while (box.children.length > parts.length) box.lastElementChild.remove()
    return box
  }
  // Links to files by path in a drawn answer: one the turn lists opens (an image in the viewer, another file as its
  // plate does); any other keeps its words, with the path beside them unless they say it.
  function tieFiles(chatId, words, b) {
    const root = String(groupOf(chatId)?.workdir || '').replace(/\\/g, '/').replace(/\/+$/, '')
    for (const a of words.querySelectorAll('a.pj-file')) {
      const { at, key, file: f } = pjFileOf(a.dataset.path, root, b)
      let run = null
      if (key) run = () => lightbox(chatId, keyOf(b) + key, a)
      else if (f?.open) run = () => void downloadRef(chatId, f)
      else if (f && chatOf(chatId).canReveal) run = () => void reveal(chatId, f)
      a.title = at
      if (run) { a.dataset.on = ''; a.tabIndex = 0; a.setAttribute('role', 'button'); a.onclick = run; a.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); run() } } }
      else if (!a.textContent.includes(at)) a.append(' ', node('code', '', at))
    }
  }
  // The keys under a message: copy it, or quote all of it (its words as shown, from `box`) in the next message.
  function actions(text, box, ts) {
    const acts = node('span', 'pj-acts')
    const key = (icon, zh, en, run) => { const k = node('button'); k.type = 'button'; k.innerHTML = icon; const tip = tr(zh, en); k.title = tip; k.setAttribute('aria-label', tip); k.onclick = run; acts.append(k) }
    key(IC.copy, '复制回答', 'Copy the answer', () => copyText(text))
    key(IC.corner, '引用这条回答', 'Quote this answer', () => {
      if (!page || page.input.disabled || !selected) return
      setQuote(selected, { who: 'SintBot', when: whenOf(ts), said: shownWords(box) || text.trim(), whole: true })
    })
    return acts
  }
  // The words of a drawn message as a reader sees them, without the labels
  // and keys of its code blocks: read from a copy laid out off screen.
  function shownWords(box) {
    if (!box) return ''
    const copy = box.cloneNode(true)
    copy.querySelectorAll('.pj-code-h,.pj-code-more,button').forEach(n => n.remove())
    copy.style.cssText = 'position:fixed;left:-10000px;top:0;width:' + (box.clientWidth || 600) + 'px'
    document.body.append(copy)
    try { return copy.innerText.trim() } finally { copy.remove() }
  }
  // ── quoting ──
  // One quote waits for each conversation's next message, shown above the box;
  // the service writes it into the message (the core's words) and the page
  // shows it apart again (`quote` on a message).
  const quotes = new Map()
  // When, as a quote names it: the time, and the day too when it was not today.
  const whenOf = ts => ts ? (dayKey(ts) === dayKey(Date.now()) ? '' : dayKey(ts).slice(5) + ' ') + stamp(ts) : tr('刚才', 'earlier')
  function setQuote(chatId, q) {
    if (q && !String(q.said || '').trim()) return
    // One line of at most 80 characters, as the core counts them (by code point, no control characters).
    if (q) q = { ...q, who: [...String(q.who || '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, 80).join('').trim() || tr('有人', 'Someone') }
    if (q) quotes.set(chatId, q); else quotes.delete(chatId)
    if (chatId === selected && page) { paintQuote(); page.input.focus() }
  }
  function paintQuote() {
    if (!page) return
    const q = selected && quotes.get(selected), chip = page.qchip
    chip.hidden = !q
    if (!q) { chip._q = null; chip._lang = ''; if (chip.firstChild) chip.replaceChildren(); return }
    if (chip._q === q && chip._lang === langOf()) return
    chip._q = q; chip._lang = langOf()
    const text = node('span'), head = node('b', '', tr('引用 ', 'Quoting ') + q.who), t = node('time', '', q.when)
    head.append(t); text.append(head, node('span', '', q.said.replace(/\s+/g, ' ')))
    const x = node('button'); x.type = 'button'; x.innerHTML = IC.x
    const tip = tr('不引用了', 'Remove the quote'); x.title = tip; x.setAttribute('aria-label', tip)
    x.onclick = () => setQuote(selected, null)
    chip.replaceChildren(text, x)
  }
  // A message's quote in the record: who and when, the words; a click finds what it quoted on this page.
  function quoteBar(q) {
    const bar = node('button', 'pj-qbar'); bar.type = 'button'
    const text = node('span'); text.append(node('small', '', tr('引用 ', 'Quoting ') + q.who + ' ' + q.when), node('span', '', q.said))
    bar.append(text); bar.title = tr('点一下跳到原消息', 'Click to go to the quoted message')
    bar.onclick = () => {
      const want = q.said.replace(/…$/, '').replace(/\s+/g, ' ').trim().slice(0, 60)
      const all = [...(page?.col.querySelectorAll('[data-qwho]') || [])].filter(n => n.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).reverse()
      // Read as the quote was taken (without the labels of code blocks), so the two compare;
      // the one that person said at that time first, then any with the same words.
      const said = n => shownWords(n).replace(/\s+/g, ' ').includes(want)
      const theirs = n => n.dataset.qwho === q.who && whenOf(Number(n.dataset.qat) || 0) === q.when
      const hit = all.find(n => theirs(n) && said(n)) || all.find(said)
      if (!hit) { toast(tr('原消息不在已读出的对话里：往上点「更早的对话」再试', 'The quoted message is not among those loaded: load earlier conversation and try again'), 'err'); return }
      hit.scrollIntoView({ block: 'center', behavior: 'smooth' })
      hit.classList.remove('pj-flash'); void hit.offsetWidth; hit.classList.add('pj-flash')
    }
    return bar
  }
  // Words chosen in one message: a key above them quotes them in the next message.
  let quoteKey = null
  function hideQuoteKey() { if (quoteKey) quoteKey.hidden = true }
  function offerQuote() {
    if (!page || !selected || page.input.disabled || !pageOn()) return hideQuoteKey()
    const sel = window.getSelection(), said = sel && !sel.isCollapsed ? sel.toString().trim() : ''
    const from = n => (n?.nodeType === 1 ? n : n?.parentElement)?.closest?.('[data-qwho]')
    const at = said && from(sel.anchorNode)
    if (!at || at !== from(sel.focusNode) || !page.col.contains(at)) return hideQuoteKey()
    if (!quoteKey) {
      quoteKey = node('button', 'btn sm pj-qf'); quoteKey.type = 'button'; quoteKey.innerHTML = IC.corner + '<span></span>'
      // Pressing it must not drop the selection before the click reads it.
      quoteKey.addEventListener('mousedown', e => e.preventDefault())
      document.body.append(quoteKey)
    }
    put(quoteKey.lastChild, tr('引用', 'Quote'))
    quoteKey.onclick = () => {
      const now = window.getSelection(), words = (now && !now.isCollapsed ? now.toString().trim() : '') || said
      if (words) setQuote(selected, { who: at.dataset.qwho, when: whenOf(Number(at.dataset.qat) || 0), said: words, whole: false })
      now?.removeAllRanges(); hideQuoteKey()
    }
    quoteKey.hidden = false
    const r = sel.getRangeAt(0).getBoundingClientRect(), w = quoteKey.offsetWidth, h = quoteKey.offsetHeight, top = page.flow.getBoundingClientRect().top
    quoteKey.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px'
    quoteKey.style.top = (r.top - h - 6 < top ? r.bottom + 6 : r.top - h - 6) + 'px'
  }
  // What one message shows on its plate: who and when, its images, its words, its other files.
  function saidNode(el, old, at, m, who, ts = 0, sender = '') {
    const one = node('div'); one.append(who)
    if (m.quote) one.append(quoteBar(m.quote))
    if (m.media?.items?.length) { const g = galleryNode(selected, m.media, at, old); el._gal.set(at, g); one.append(g) }
    if (m.text || (!m.files?.length && !m.media?.items?.length && !m.quote)) {
      const words = node('div', 'pj-text', m.text || ''); words.dataset.qwho = sender || tr('有人', 'Someone'); words.dataset.qat = String(ts || 0); one.append(words)
    }
    if (m.files?.length) one.append(filesNode(selected, m.files))
    return one
  }
  function turnNode(b, old) {
    const el = node('article', 'pj-turn'); el.dataset.tone = b.tone; el._gal = new Map()
    const parts = new Set(b.parts || [])
    if (b.asks?.length) {
      const ask = node('div', 'pj-ask')
      b.asks.forEach((a, i) => ask.append(saidNode(el, old, keyOf(b) + ':a' + i, a,
        whoLine(a.sender || tr('有人', 'Someone'), i === 0 ? b.ts : 0, b.open && a.state === 'accepted' && b.tag === 'running' ? node('span', 'pj-wait', tr('还没读到', 'not read yet')) : null), b.ts, a.sender)))
      el.append(ask)
    }
    for (const n of b.notes || []) { const line = node('div', 'pj-sub'); line.append(node('span', '', n.text || ''), node('time', '', stamp(n.ts))); el.append(line) }
    const running = b.open && (b.tag === 'running' || b.tag === 'sending')
    const ans = node('div', 'pj-ans')
    // One line about the work: who, how it stands, when and how long, what it took.
    const hd = node('div', 'pj-hd'); hd.append(node('b', '', 'SintBot'))
    const tag = tagNode(b); if (tag) hd.append(tag)
    if (!b.open && b.endedAt) hd.append(node('time', '', stamp(b.endedAt)))
    if (!b.open && b.ms) hd.append(node('span', 'pj-dur', clock(b.ms)))
    if (running && b.startedAt) { const t = node('span', 'pj-dur'); t.dataset.since = String(b.startedAt); t.textContent = clock(Date.now() - b.startedAt); hd.append(t) }
    let steps = null
    if (parts.has('process')) {
      // The line says how many steps and subagents; the fold lists them, then the tools it used by kind.
      const list = b.milestones || [], subsN = running ? b.agents?.total || 0 : Math.max(b.subs?.n || 0, (b.subagents || []).length)
      const counts = [list.length ? tr(list.length + ' 步', list.length + (list.length === 1 ? ' step' : ' steps')) : '',
        subsN ? tr(subsN + ' 个子代理', subsN + (subsN === 1 ? ' subagent' : ' subagents')) : ''].filter(Boolean).join(' · ')
      const label = running && counts ? counts : tr('过程', 'Process') + (counts ? ' ' + counts : '')
      const open = old ? old.querySelector('button.pj-proc')?.getAttribute('aria-expanded') === 'true' : running && list.length > 0
      const fold = node('button', 'pj-proc'); fold.type = 'button'; fold.setAttribute('aria-expanded', String(open)); fold.append(node('span', '', label))
      fold.title = tr('过程', 'Process')
      steps = node('div', 'pj-steps'); steps.hidden = !open
      for (const m of list) steps.append(node('div', '', m))
      if (!running && b.subagents?.length) {
        const more = subsN - b.subagents.length
        steps.append(node('div', 'pj-cap2', tr('子代理', 'Subagents') + (more > 0 ? tr('（另有 ' + more + ' 个没列出）', ' (' + more + ' more not listed)') : '')))
        for (const a of b.subagents) {
          const row = node('div', 'pj-agent'), end = node('i', '', a.done ? tr('完成', 'Done') : tr('没跑完', 'Not finished'))
          if (!a.done) end.dataset.s = 'cut'
          row.append(node('span', '', [a.model, a.effort].filter(Boolean).join('·') || '—'), node('b', '', a.title || tr('子任务', 'Subtask')), node('span', '', a.ms != null ? clock(a.ms) : ''), end)
          steps.append(row)
        }
      }
      const words = b.toolWords || []
      if (words.length) {
        const used = node('div', 'pj-tools', tr('用到：', 'Used: ') + words.map((w, i) => tr(w.zh + ' ' + w.n + (i === 0 ? ' 次' : ''), w.en + ' ' + w.n)).join(' · '))
        used.title = words.flatMap(w => w.names).join('  '); steps.append(used)
      }
      if (b.subs?.n > 0 && b.subs.tokens) {
        const sub = b.subs, t = sub.tokens
        steps.append(node('div', 'pj-tools', [tr('子代理用量', 'Subagents used') + ` ↑${num((t.in || 0) + (t.cr || 0) + (t.cw || 0))} ↓${num(t.out || 0)}`, sub.depth > 1 ? tr('最深 ' + sub.depth + ' 层', 'depth ' + sub.depth) : '', sub.failed > 0 ? tr(sub.failed + ' 个没跑完', sub.failed + ' not finished') : ''].filter(Boolean).join(' · ')))
      }
      const box = steps
      fold.onclick = () => { const now = fold.getAttribute('aria-expanded') !== 'true'; fold.setAttribute('aria-expanded', String(now)); box.hidden = !now }
      hd.append(fold)
    }
    ans.append(hd)
    if (steps) ans.append(steps)
    if (b.bare) ans.append(node('div', 'pj-note', b.tag === 'running' ? tr('正在处理这条消息', 'Processing this message') : tr('消息已登记，等待处理', 'Message recorded, waiting to be processed')))
    if (b.open) {
      // What it has said so far: one box kept across redraws, so only the end of the text is drawn again.
      el._live = old?._live || node('div', 'pj-md pj-live'); ans.append(el._live); paintLive(el, b)
    } else if (parts.has('answer')) { const words = markdown(b.reply || ''); tieFiles(selected, words, b); words.dataset.qwho = 'SintBot'; words.dataset.qat = String(b.endedAt || b.ts || 0); ans.append(words); el._words = words }
    else if (!b.bare && !parts.has('error') && b.tag !== 'silent') ans.append(node('div', 'pj-note', tr('（没有回复内容）', '(No reply content)')))
    // The images and files it sent in the conversation, under what it said; then the project files its answer names.
    if (b.sent?.items?.length || b.sentFiles?.length) {
      const at = keyOf(b) + ':s', box = node('div', 'pj-sent'), cap = node('div', 'pj-cap')
      const names = [...(b.sent?.items || []), ...(b.sentFiles || [])].map(i => i.name).filter(Boolean)
      cap.append(node('i', '', tr('发到', 'Sent to the ') + word(NOUN, viewOf(selected)?.noun || 'group') + tr('里', '')))
      if (names.length) cap.append(node('span', '', names.slice(0, 3).join('、') + (names.length > 3 ? ' …' : '')))
      box.append(cap)
      if (b.sent?.items?.length) { const g = galleryNode(selected, b.sent, at, old); el._gal.set(at, g); box.append(g) }
      if (b.sentFiles?.length) { const f = sentFilesNode(selected, b.sentFiles, at + 'f', old); el._gal.set(at + 'f', f); box.append(f) }
      ans.append(box)
    }
    if (b.named) {
      const at = keyOf(b) + ':n', box = node('div', 'pj-sent'), cap = node('div', 'pj-cap')
      cap.append(node('i', '', tr('回答里提到的文件', 'Files the answer names')))
      box.append(cap)
      if (b.named.media?.items?.length) { const g = galleryNode(selected, b.named.media, at, old); el._gal.set(at, g); box.append(g) }
      if (b.named.files?.length) { const f = sentFilesNode(selected, b.named.files, at + 'f', old); el._gal.set(at + 'f', f); box.append(f) }
      ans.append(box)
    }
    if (parts.has('status')) ans.append(statusNode(b))
    if (parts.has('error')) ans.append(node('div', 'pj-err', b.err || ''))
    if (b.truncated) ans.append(node('div', 'pj-note', tr('内容较长，记录里截断了。', 'Long content was cut short in this record.')))
    // Under the answer: the model it ran on and the tokens; the cache and any wait in the tooltip.
    const use = [], more = []
    if (parts.has('usage') && b.tokens) {
      const t = b.tokens, cr = t.cr || 0, cw = t.cw || 0, wait = b.startedAt && b.ts ? b.startedAt - b.ts : 0
      const model = b.model ? (typeof modelName === 'function' ? modelName(b.model) : '') || b.model : ''
      use.push([model, b.effortLabel || b.effort || ''].filter(Boolean).join('·'), '↑' + num((t.in || 0) + cr + cw) + ' ↓' + num(t.out || 0))
      more.push(cr || cw ? tr('缓存 ', 'cache ') + num(cr) + (cw ? ' / ' + tr('写 ', 'write ') + num(cw) : '') : '', wait > 1500 ? tr('排队 ', 'queued ') + clock(wait) : '')
    }
    const line = use.filter(Boolean).join(' · '), spoke = parts.has('answer') && (b.reply || '').trim()
    if (line || spoke) {
      const ft = node('div', 'pj-ft'); ft.append(node('div', 'pj-use', line)); ft.lastChild.title = [line, ...more].filter(Boolean).join(' · ')
      if (spoke) ft.append(actions(b.reply, el._words, b.endedAt || b.ts))
      ans.append(ft)
    }
    el.append(ans)
    return el
  }
  // A running turn's state, as the card's: what it is doing now (and how long it
  // has been quiet past the card's limit), then who is working, the binary
  // core's rows drawn as a tree.
  const LEADS = [['\u2502 ', 'pipe'], ['\u3000', 'gap'], ['\u251C', 'mid'], ['\u2514', 'end']]
  function leadNode(lead, down) {
    const box = node('span', 'pj-ld')
    if (lead === '\u25CF') { const dot = node('i'); dot.dataset.k = 'root'; if (down) dot.dataset.down = ''; box.append(dot); return box }
    let rest = String(lead || '')
    while (rest.length) {
      const hit = LEADS.find(([mark]) => rest.startsWith(mark))
      if (!hit) { rest = rest.slice(1); continue }
      const cell = node('i'); cell.dataset.k = hit[1]; box.append(cell); rest = rest.slice(hit[0].length)
    }
    return box
  }
  function quietText(el) {
    const ms = Date.now() - Number(el.dataset.alive || 0)
    return ms >= Number(el.dataset.quiet || 120000) ? tr('· ' + Math.floor(ms / 60000) + ' 分钟没动静', '· quiet for ' + Math.floor(ms / 60000) + ' min') : ''
  }
  function paintQuiet(el) {
    put(el, quietText(el))
    const line = el.parentElement; if (line) line.hidden = !line.dataset.doing && !el.textContent
  }
  function statusNode(b) {
    const box = node('div', 'pj-st'), now = node('div', 'pj-now')
    const doing = tr(b.doing, b.doingEn?.length ? b.doingEn : b.doing) || []
    now.append(node('i', '', tr('正在', 'Now')))
    if (doing.length) { now.append(node('span', '', doing.join(' · '))); now.dataset.doing = '1' }
    const quiet = node('em'); quiet.dataset.alive = String(b.aliveAt || b.startedAt || Date.now()); quiet.dataset.quiet = String(b.quietAfterMs || 120000)
    now.append(quiet); box.append(now); paintQuiet(quiet)
    const rows = b.agents?.rows || []
    rows.forEach((r, i) => {
      const t = node('span', 'pj-tm')
      if (r.since != null) { t.dataset.since = String(r.since); t.textContent = clock(Date.now() - r.since) }
      box.append(leadNode(r.lead, r.role === 'main' && i + 1 < rows.length), node('span', 'pj-rl', r.role === 'main' ? 'Main' : 'Sub'),
        node('span', 'pj-md2', [r.model, r.effort, r.speed === 'fast' ? 'Fast' : ''].filter(Boolean).join('·') || '—'), node('span', 'pj-tt', r.title || ''), t)
    })
    return box
  }
  function paintLive(el, b) {
    const box = el._live; if (!box) return
    const text = b.reply || ''
    if (box._text !== text) { box._text = text; markdown(text, box) }
    box.hidden = !text.trim()
  }
  function messageNode(b, old) {
    if (b.type === 'out' && b.tone === 'note') {
      const el = node('div', 'pj-msg note'); el.append(node('span', '', b.text || ''), node('time', '', stamp(b.ts))); return el
    }
    const el = node('div', 'pj-msg'); el.dataset.tone = b.tone || 'plain'; el._gal = new Map()
    if (b.type === 'in') {
      const ask = node('div', 'pj-ask')
      ask.append(saidNode(el, old, keyOf(b), b, whoLine(b.sender || tr('有人', 'Someone'), b.ts), b.ts, b.sender))
      el.append(ask)
    } else {
      const hd = node('div', 'pj-hd'); hd.append(node('b', '', 'SintBot'), node('time', '', stamp(b.ts)))
      const words = markdown(b.text || ''); tieFiles(selected, words, {}); words.dataset.qwho = 'SintBot'; words.dataset.qat = String(b.ts || 0)
      if ((b.text || '').trim()) hd.append(actions(b.text, words, b.ts))
      el.append(hd, words)
      if (b.media?.items?.length) { const g = galleryNode(selected, b.media, keyOf(b), old); el._gal.set(keyOf(b), g); el.append(g) }
    }
    return el
  }
  function paintFlow() {
    if (!page || !selected) return
    const st = chatOf(selected), g = groupOf(selected), flow = page.flow, col = page.col
    const near = flow.scrollHeight - flow.scrollTop - flow.clientHeight < 120
    const wanted = []
    if (!st.loaded && !st.error) wanted.push(cached(st, 'hello', 'l' + langOf(), () => node('div', 'pj-hello', tr('读取中…', 'Loading…'))))
    else if (st.error && !st.blocks.length) wanted.push(cached(st, 'hello', 'e' + st.error + langOf(), () => {
      const box = node('div', 'pj-hello'); box.append(node('b', '', tr('对话读取失败', 'The conversation could not be read')), document.createTextNode(st.error + ' '))
      const again = node('button', 'pj-more', tr('再试一次', 'Try again')); again.type = 'button'; again.onclick = () => void load(selected); box.append(again); return box }))
    else if (!st.blocks.length) wanted.push(cached(st, 'hello', 'n' + (g?.platform || '') + langOf(), () => {
      const box = node('div', 'pj-hello')
      if (g?.platform === 'local') box.append(node('b', '', tr('在这台电脑上直接对话', 'Talk to it on this computer')),
        document.createTextNode(tr('直接说要做什么。它会在上面的项目目录里，用这台电脑上的 Claude Code 或 Codex 处理，结果回到这里。对话记录只保存在这台电脑上。', 'Say what you need. Claude Code or Codex on this computer works in the folder above and answers here. The conversation stays on this computer.')))
      else box.append(node('b', '', tr('这里还没有对话', 'No conversation here yet')),
        document.createTextNode(tr('交给 SintBot 的消息和它的回复会显示在这里。在群里找它，或者在下面直接写。', 'Messages given to SintBot and its replies appear here. Ask it in the chat, or write below.')))
      return box }))
    else {
      if (st.before) wanted.push(cached(st, 'more', String(st.older) + langOf(), () => {
        const more = node('button', 'pj-more', st.older ? tr('读取中…', 'Loading…') : tr('更早的对话', 'Earlier conversation')); more.type = 'button'; more.onclick = () => void loadOlder(selected); return more }))
      let day = ''
      for (const b of st.blocks) {
        const ts = b.ts || 0, key = ts ? dayKey(ts) : day
        if (key && key !== day) { day = key; wanted.push(cached(st, 'day:' + key, dayLabel(ts), () => node('div', 'pj-day', dayLabel(ts)))) }
        // A running task's text is not part of what makes its node: it is drawn into the node's own box.
        const liveTurn = b.type === 'turn' && b.open
        const el = cached(st, keyOf(b), JSON.stringify(liveTurn ? { ...b, reply: '' } : b) + langOf(), old => b.type === 'turn' ? turnNode(b, old) : messageNode(b, old))
        if (liveTurn) paintLive(el, b)
        wanted.push(el)
      }
    }
    const keep = new Set(wanted)
    for (const child of [...col.children]) if (!keep.has(child)) child.remove()
    wanted.forEach((n, i) => { if (col.children[i] !== n) col.insertBefore(n, col.children[i] || null) })
    const live = new Set(wanted.map(n => n._key))
    for (const k of [...st.nodes.keys()]) if (!live.has(k)) st.nodes.delete(k)
    unwatchGone(); releasePlayers()
    if (st.first || near) { flow.scrollTop = flow.scrollHeight; if (st.loaded && flow.clientHeight > 0) st.first = false }
    const problem = !online ? tr('连接已断开，显示的是最后收到的内容', 'Disconnected; showing what was last received')
      : st.storageError ? tr('对话记录没能写入磁盘，新的内容可能缺失', 'The conversation record could not be written; new content may be missing') : ''
    put(page.warn, problem); page.warn.hidden = !problem
    { const tip = tr('回到最新', 'Back to the latest'); if (page.latest.getAttribute('aria-label') !== tip) { page.latest.title = tip; page.latest.setAttribute('aria-label', tip) } }
  }
  function cached(st, key, sig, make) {
    const hit = st.nodes.get(key)
    if (hit && hit.sig === sig) return hit.el
    const el = make(hit?.el || null); el._key = key
    st.nodes.set(key, { sig, el })
    return el
  }
  // The newest page beside what was read before: its own blocks and every
  // block that was still open give way to it (a task that closed moves to
  // where its line was written; one merged into another is gone), earlier
  // closed blocks stay in front. With nothing in common (a long time away),
  // the newest page stands alone and earlier pages are read again from it.
  // A message drawn alone before its task was there, and now part of a task
  // on the newest page (asked in it, or a note under it), goes too.
  const pjMergeTail = (cached, blocks) => {
    const key = b => b.type + ':' + b.id, fresh = new Set(blocks.map(key))
    if (!cached.some(b => fresh.has(key(b)))) return null
    const held = new Set(blocks.filter(b => b.type === 'turn').flatMap(b => [...(b.asks || []), ...(b.notes || [])].map(m => m.id)))
    return cached.filter(b => !fresh.has(key(b)) && !b.open && !(b.type !== 'turn' && held.has(b.id))).concat(blocks)
  }
  /* end pjMergeTail */
  function mergeTail(st, blocks, before) {
    const merged = st.loaded ? pjMergeTail(st.blocks, blocks) : null
    if (!merged) { st.blocks = blocks; st.before = before; return }
    st.blocks = merged
  }
  async function load(chatId) {
    const st = chatOf(chatId)
    if (st.loading) { st.dirty = true; return }
    st.loading = true; st.dirty = false; st.lastAt = Date.now()
    try {
      const r = await api('/api/conversation?chatId=' + encodeURIComponent(chatId) + '&limit=40')
      mergeTail(st, Array.isArray(r.blocks) ? r.blocks : [], r.before || null)
      st.loaded = true; st.error = ''; st.session = r.session || null; st.storageError = !!r.storageError; st.canReveal = r.canReveal === true
    } catch (e) { st.error = said(e); if (!st.loaded) st.blocks = [] }
    finally { st.loading = false }
    if (chatId === selected) { paintFlow(); paintHead() }
    if (st.dirty) refresh(chatId)
  }
  async function loadOlder(chatId) {
    const st = chatOf(chatId)
    if (!st.before || st.older) return
    st.older = true; if (chatId === selected) paintFlow()
    try {
      const r = await api('/api/conversation?chatId=' + encodeURIComponent(chatId) + '&limit=40&before=' + encodeURIComponent(st.before))
      const seen = new Set(st.blocks.map(keyOf)), older = (Array.isArray(r.blocks) ? r.blocks : []).filter(b => !seen.has(keyOf(b)))
      st.blocks = older.concat(st.blocks); st.before = r.before || null
    } catch (e) { toast(said(e), 'err') }
    finally { st.older = false }
    if (chatId !== selected) return
    const flow = page.flow, height = flow.scrollHeight, top = flow.scrollTop
    paintFlow(); flow.scrollTop = top + (flow.scrollHeight - height)
  }
  // At most one read at a time and one a moment: a running task reports several times a second.
  function refresh(chatId) {
    const st = chatOf(chatId)
    if (st.timer) return
    const wait = Math.max(120, 700 - (Date.now() - st.lastAt))
    // A page nobody is looking at reads nothing; it reads again when it comes back to the front.
    st.timer = setTimeout(() => { st.timer = 0; if (chatId === selected && pageOn() && !document.hidden) void load(chatId); else st.stale = true }, wait)
  }
  const WHERE = {
    queued: w => tr('已排队' + (w.ahead ? '，前面还有 ' + w.ahead + ' 条' : ''), 'Queued' + (w.ahead ? ', ' + w.ahead + ' ahead' : '')),
    following: () => tr('已受理，模型读到后才算加入当前任务', 'Accepted; it joins the task once the model reads it'),
    joined: () => tr('已加入正在处理的任务', 'Joined the running task'),
    duplicate: () => tr('这句已经提交过，不会重复处理', 'Already submitted; it will not run twice'),
    unconfirmed: () => tr('已记下，但还没确认开始处理；稍后看这里的回复', 'Recorded, not yet confirmed as started; watch for the reply here'),
  }
  // ── attachments ──
  const FILE_BYTES = 25 * 1024 * 1024, FILE_COUNT = 9
  const SHOWN = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
  const trays = new Map()   // chatId -> what goes with its next message
  const trayOf = id => { let tray = trays.get(id); if (!tray) { tray = []; trays.set(id, tray) } return tray }
  const filesOn = () => !!S?.runtimeCapabilities?.files && (S.runtimeCapabilities.allowed?.POST || []).includes('/api/upload')
  const sizeText = n => n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n < 10485760 ? (n / 1048576).toFixed(1) : Math.round(n / 1048576)) + ' MB'
  const extText = name => (/\.([A-Za-z0-9]{1,5})$/.exec(name || '')?.[1] || '').toUpperCase() || tr('文件', 'FILE')
  function fnNode(name, small) { const fn = node('span', 'pj-fn'); fn.append(node('b', '', name), node('small', '', small)); return fn }
  // Files too large to upload, by conversation: the line above the box says where to put them instead.
  const tooBig = new Map()
  function addFiles(list) {
    if (!selected || !page || page.input.disabled || !filesOn() || !list.length) return
    const chatId = selected, tray = trayOf(chatId), big = []
    tooBig.delete(chatId)
    for (const file of list) {
      if (tray.length >= FILE_COUNT) { toast(tr('一条消息最多带 ' + FILE_COUNT + ' 个附件', 'At most ' + FILE_COUNT + ' attachments per message'), 'err'); break }
      if (file.size > FILE_BYTES) { big.push(file.name || tr('这个文件', 'This file')); continue }
      if (!file.size) { toast(tr(file.name + ' 是空的', file.name + ' is empty'), 'err'); continue }
      // A pasted screenshot comes without a name of its own.
      const name = file.name && file.name !== 'image.png' ? file.name : tr('截图', 'Screenshot') + '-' + new Date().toTimeString().slice(0, 8).replace(/:/g, '') + '.' + ((file.type || '').split('/')[1] || 'png')
      const image = SHOWN.has(file.type)
      const item = { key: requestId(), name, size: file.size, type: file.type || '', image, state: 'up', loaded: 0, id: null, url: image ? URL.createObjectURL(file) : '', file, xhr: null, error: '' }
      tray.push(item); upload(chatId, item)
    }
    if (big.length) { tooBig.set(chatId, big); toast(tr('文件超过 25 MB，传不上来', 'Over 25 MB: it cannot be uploaded'), 'err') }
    paintTray(); page.input.focus()
  }
  function upload(chatId, item) {
    const xhr = new XMLHttpRequest(); item.xhr = xhr
    xhr.open('POST', '/api/upload?chatId=' + encodeURIComponent(chatId) + '&name=' + encodeURIComponent(item.name))
    xhr.setRequestHeader('X-Sbot-Token', TOKEN)
    xhr.setRequestHeader('Content-Type', item.type || 'application/octet-stream')
    xhr.upload.onprogress = e => { if (e.lengthComputable) { item.loaded = e.loaded / e.total; if (item.bar) item.bar.style.transform = 'scaleX(' + item.loaded + ')' } }
    const settle = (ok, error) => {
      item.xhr = null; item.state = ok ? 'ok' : 'err'; item.error = error || ''
      if (ok) item.file = null
      if (chatId === selected) { paintTray(); paintDock(groupOf(chatId), viewOf(chatId), liveOf(chatId)) }
    }
    xhr.onload = () => {
      let answer = {}; try { answer = JSON.parse(xhr.responseText) } catch {}
      if (xhr.status === 200 && answer.file?.id) { item.id = answer.file.id; settle(true) }
      else settle(false, said({ message: answer.error || tr('上传失败', 'Upload failed') }))
    }
    xhr.onerror = () => settle(false, tr('上传失败：连接断了', 'Upload failed: the connection dropped'))
    xhr.send(item.file)
  }
  function removeItem(chatId, key) {
    const tray = trayOf(chatId), at = tray.findIndex(item => item.key === key)
    if (at < 0) return
    const [item] = tray.splice(at, 1); item.xhr?.abort(); if (item.url) URL.revokeObjectURL(item.url)
    if (chatId === selected) { paintTray(); paintDock(groupOf(chatId), viewOf(chatId), liveOf(chatId)); page.input.focus() }
  }
  function trayNode(chatId, item) {
    const el = node('div', 'pj-att' + (item.image ? ' img' : '')); el.dataset.s = item.state
    el.title = item.state === 'err' ? item.error + ' · ' + tr('点一下重试', 'click to try again') : item.name + ' · ' + sizeText(item.size)
    if (item.image) { const img = node('img'); img.src = item.url; img.alt = item.name; el.append(img) }
    else el.append(node('span', 'pj-ext', extText(item.name)), fnNode(item.name, item.state === 'err' ? tr('没传上', 'Not uploaded') : sizeText(item.size)))
    if (item.state === 'up') { item.bar = node('i', 'pj-bar'); item.bar.style.transform = 'scaleX(' + item.loaded + ')'; el.append(item.bar) } else item.bar = null
    if (item.state === 'err' && item.file) el.onclick = () => { item.state = 'up'; item.loaded = 0; upload(chatId, item); paintTray(); paintDock(groupOf(chatId), viewOf(chatId), liveOf(chatId)) }
    const rm = node('button', 'pj-rm'); rm.type = 'button'; rm.innerHTML = IC.x
    const tip = tr('移除 ', 'Remove ') + item.name; rm.title = tip; rm.setAttribute('aria-label', tip)
    rm.onclick = e => { e.stopPropagation(); removeItem(chatId, item.key) }
    el.append(rm)
    return el
  }
  function paintTray() {
    if (!page || !selected) return
    const tray = trayOf(selected)
    page.tray.hidden = !tray.length
    page.tray.replaceChildren(...tray.map(item => trayNode(selected, item)))
    // A model card marked as not seeing images gets a placeholder line for each one it reads.
    const g = groupOf(selected), name = g && (g.brain?.provider || g.effectiveProvider || g.provider || S.defaultProvider)
    const blind = tray.some(item => item.image) && (S.providers || []).find(p => p.name === name)?.vision === false
    const big = tooBig.get(selected) || [], folder = g?.workdir ? (typeof tildePath === 'function' ? tildePath(g.workdir) : g.workdir) : ''
    const lines = [big.length ? tr(big.join('、') + ' 超过 25 MB，传不上来。把它放进项目文件夹' + (folder ? ' ' + folder : '') + '，在消息里写出它的路径，它会直接去读。',
      big.join(', ') + (big.length === 1 ? ' is' : ' are') + ' over 25 MB and cannot be uploaded. Put ' + (big.length === 1 ? 'it' : 'them') + ' in the project folder' + (folder ? ' ' + folder : '') + ' and write the path in your message; it reads ' + (big.length === 1 ? 'it' : 'them') + ' from there.') : '',
      blind ? tr('这个模型看不了图：它读到的每张图片都会换成一句占位文字', 'This model cannot see images: each one it reads turns into a placeholder line') : ''].filter(Boolean)
    put(page.hint, lines.join('\n'))
    page.hint.hidden = !lines.length
  }
  // A file or an image a message carried, read with this page's key: never through an address that holds it.
  const fileUrl = (chatId, id) => '/api/upload?chatId=' + encodeURIComponent(chatId) + '&id=' + encodeURIComponent(id)
  const got = r => r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))
  const fetchFile = (chatId, id) => fetch(fileUrl(chatId, id), { headers: { 'X-Sbot-Token': TOKEN } }).then(got)
  // An image by the reference the service gave: `u:<id>` one the console sent, any other one /api/media keeps.
  const fetchImage = (chatId, ref, again) => ref.startsWith('u:') ? fetchFile(chatId, ref.slice(2))
    : fetch('/api/media?chatId=' + encodeURIComponent(chatId) + '&ref=' + encodeURIComponent(ref) + (again ? '&again=1' : ''), { headers: { 'X-Sbot-Token': TOKEN } }).then(got)
  // At most so many images stay in memory: the one used longest ago goes first,
  // and every one of a project goes when another is opened. A tile showing one
  // that goes is emptied too unless it is near the view; it loads again when it
  // comes near (the browser keeps a copy).
  const MAX_BLOBS = 60, blobs = new Map(), users = new Map(), weight = new Map() // key -> tiles drawn with it; key -> bytes
  function letGo(key) {
    const made = blobs.get(key); blobs.delete(key); weight.delete(key); made?.then(url => URL.revokeObjectURL(url), () => {})
    for (const tile of users.get(key) || []) tile._unload?.()
    users.delete(key)
  }
  function dropImages(keep) { for (const key of [...blobs.keys()]) if (!key.startsWith(keep + ':')) letGo(key) }
  function imageOf(chatId, ref, again = false) {
    const key = chatId + ':' + ref
    let made = blobs.get(key)
    if (made && !again) { blobs.delete(key); blobs.set(key, made); return made }
    if (made) letGo(key)
    made = fetchImage(chatId, ref, again).then(blob => { weight.set(key, blob.size); return URL.createObjectURL(blob) })
    made.catch(() => { if (blobs.get(key) === made) blobs.delete(key) })
    blobs.set(key, made)
    while (blobs.size > MAX_BLOBS) letGo(blobs.keys().next().value)
    return made
  }
  async function download(chatId, f) {
    try {
      const url = URL.createObjectURL(await fetchFile(chatId, f.id)), a = node('a')
      a.href = url; a.download = f.name || 'file'; document.body.append(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 60e3)
    } catch { toast(tr('这个文件已经不在了', 'This file is no longer there'), 'err') }
  }
  // A file under a turn (one the service sent, or one of the project its answer
  // names), by the reference the service gave: fetched whole with this page's key.
  const fetchRef = (chatId, ref) => fetch('/api/media?chatId=' + encodeURIComponent(chatId) + '&ref=' + encodeURIComponent(ref), { headers: { 'X-Sbot-Token': TOKEN } }).then(got)
  async function downloadRef(chatId, f) {
    try {
      const url = URL.createObjectURL(await fetchRef(chatId, f.ref)), a = node('a')
      a.href = url; a.download = f.name || 'file'; document.body.append(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 60e3)
    } catch { toast(tr('这个文件已经不在了', 'This file is no longer there'), 'err') }
  }
  async function reveal(chatId, f) {
    try { await api('/api/media/reveal', 'POST', { chatId, ref: f.ref }) } catch (e) { toast(said(e), 'err') }
  }
  const revealWord = () => (typeof S !== 'undefined' && S?.hostPlatform === 'win32') ? tr('在资源管理器中显示', 'Show in Explorer') : tr('在访达中显示', 'Show in Finder')
  // Videos and audio play in place once asked (fetched then, not before); any other file is a plate to download.
  // Kept across redraws while the same files are listed, so a video that plays goes on playing.
  function sentFilesNode(chatId, files, at, old) {
    const sig = JSON.stringify([langOf(), files.map(f => [f.ref, f.show, f.open, f.size])])
    const kept = old?._gal?.get(at)
    if (kept && kept._sig === sig) return kept
    const row = node('div', 'pj-files pj-sentfiles'); row._sig = sig
    const local = !!chatOf(chatId).canReveal
    for (const f of files) {
      const one = node('div', 'pj-fone')
      const key = node('button', 'pj-fchip'); key.type = 'button'
      const playable = f.open && (f.show === 'video' || f.show === 'audio')
      const small = sizeText(f.size) + (f.open ? '' : ' · ' + (local ? tr('点开在文件夹里看', 'shown in its folder') : tr('较大，在本机打开', 'open on its computer')))
      key.append(node('span', 'pj-ext', playable ? '' : extText(f.name)), fnNode(f.name, small))
      if (playable) { const ic = key.querySelector('.pj-ext'); ic.innerHTML = IC.play; ic.classList.add('pj-play') }
      key.title = playable ? tr('播放 ', 'Play ') + f.name : f.open ? tr('下载 ', 'Download ') + f.name : local ? revealWord() : f.name
      key.onclick = async () => {
        if (playable) {
          key.disabled = true
          try {
            const blob = await fetchRef(chatId, f.ref)
            // Left the page while it came (another project, a redraw): nothing plays where it cannot be stopped.
            if (!one.isConnected) return
            const url = URL.createObjectURL(blob), media = node(f.show === 'video' ? 'video' : 'audio', 'pj-player')
            media.controls = true; media.playsInline = true; media.src = url; media.title = f.name
            players.set(url, media); one.replaceChild(media, key); media.play?.().catch(() => {})
          } catch { key.disabled = false; toast(tr('这个文件已经不在了', 'This file is no longer there'), 'err') }
        } else if (f.open) void downloadRef(chatId, f)
        else if (local) void reveal(chatId, f)
      }
      one.append(key)
      if (local && (f.open || playable)) {
        const r = node('button', 'iconbtn sm pj-reveal'); r.type = 'button'; r.innerHTML = IC.folder
        const tip = revealWord(); r.title = tip; r.setAttribute('aria-label', tip); r.onclick = () => void reveal(chatId, f)
        one.append(r)
      }
      if (playable) {
        const d = node('button', 'iconbtn sm pj-reveal'); d.type = 'button'; d.innerHTML = IC.download
        const tip = tr('下载', 'Download'); d.title = tip; d.setAttribute('aria-label', tip); d.onclick = () => void downloadRef(chatId, f)
        one.append(d)
      }
      row.append(one)
    }
    return row
  }
  // The files a message carried that are not images.
  function filesNode(chatId, files) {
    const row = node('div', 'pj-files')
    for (const f of files) {
      if (f.gone) { const chip = node('span', 'pj-fchip gone'); chip.append(node('span', 'pj-ext', extText(f.name)), fnNode(f.name || tr('附件', 'Attachment'), tr('已清理', 'Removed'))); row.append(chip); continue }
      const key = node('button', 'pj-fchip'); key.type = 'button'; key.title = tr('下载 ', 'Download ') + f.name
      key.append(node('span', 'pj-ext', extText(f.name)), fnNode(f.name, sizeText(f.size)))
      key.onclick = () => void download(chatId, f)
      row.append(key)
    }
    return row
  }
  // Tiles fetch their image when they come near the page's view, through one
  // watcher; a tile no longer on the page is let go at the next drawing.
  let watcher = null
  const watched = new Set()
  function watch(tile) {
    if (!watcher) watcher = new IntersectionObserver(entries => {
      for (const e of entries) if (e.isIntersecting) { watcher.unobserve(e.target); watched.delete(e.target); e.target._load?.() }
    }, { root: page?.flow || null, rootMargin: '600px 0px' })
    watched.add(tile); watcher.observe(tile)
  }
  function unwatchGone() { for (const tile of watched) if (!tile.isConnected) { watcher?.unobserve(tile); watched.delete(tile) } }
  function unwatchAll() { watcher?.disconnect(); watcher = null; watched.clear(); releasePlayers() }
  // A played video or audio holds its file in memory: let it go once its player has left the page.
  const players = new Map() // blob url -> player
  function releasePlayers() { for (const [url, el] of players) if (!el.isConnected) { el.removeAttribute('src'); el.load?.(); URL.revokeObjectURL(url); players.delete(url) } }
  // A single image takes its own shape within 360 by 280 once its size is known; remembered, so a redraw does not jump.
  const dims = new Map()
  function shape(tile, wh) {
    if (!wh) return
    const k = Math.min(1, 360 / wh[0], 280 / wh[1])
    tile.style.width = Math.max(48, Math.round(wh[0] * k)) + 'px'; tile.style.height = Math.max(48, Math.round(wh[1] * k)) + 'px'
  }
  const nearEnd = () => !!page && page.flow.scrollHeight - page.flow.scrollTop - page.flow.clientHeight < 120
  function tileNode(chatId, item, cols, more, at) {
    const tile = node('button', 'pj-tile'), label = item.name || tr('图片', 'Image'); tile.type = 'button'; tile.dataset.at = at
    tile.setAttribute('aria-label', tr('查看 ', 'View ') + label); if (item.name) tile.title = item.name
    if (cols === 1) shape(tile, dims.get(item.ref))
    const cover = more ? node('span', 'pj-n', '+' + more) : null
    const gone = () => {
      tile.classList.add('gone'); tile.removeAttribute('aria-label'); tile._img = null
      tile.replaceChildren(node('b', '', tr('这张图取不到了', 'This image could not be loaded')), node('u', '', tr('重试', 'Try again')))
    }
    tile._load = (again = false) => {
      imageOf(chatId, item.ref, again).then(url => {
        const img = node('img'); img.alt = label; img.decoding = 'async'
        img.onload = () => {
          const end = nearEnd()
          if (cols === 1) { img.dataset.whole = ''; const wh = [img.naturalWidth, img.naturalHeight]; dims.set(item.ref, wh); if (dims.size > 500) dims.delete(dims.keys().next().value); shape(tile, wh) }
          else { const k = img.naturalWidth / img.naturalHeight / 1.5; img.toggleAttribute('data-whole', Math.max(k, 1 / k) > 1.15) }
          img.dataset.on = ''
          if (end) page.flow.scrollTop = page.flow.scrollHeight
        }
        img.onerror = gone
        img.src = url; tile.replaceChildren(img, ...(cover ? [cover] : [])); tile._img = img
        const key = chatId + ':' + item.ref; if (!users.has(key)) users.set(key, new Set()); users.get(key).add(tile)
      }, gone)
    }
    tile._unload = () => {
      if (!tile._img) return
      if (tile.isConnected && page) {
        const r = tile.getBoundingClientRect(), f = page.flow.getBoundingClientRect()
        if (r.bottom > f.top - 600 && r.top < f.bottom + 600) return
      }
      tile._img.removeAttribute('src'); tile._img = null; tile.replaceChildren(...(cover ? [cover] : []))
      if (tile.isConnected) watch(tile)
    }
    tile.onclick = () => {
      if (!tile.classList.contains('gone')) { lightbox(chatId, at, tile); return }
      tile.classList.remove('gone'); tile.replaceChildren(...(cover ? [cover] : [])); tile.setAttribute('aria-label', tr('查看 ', 'View ') + label); tile._load(true)
    }
    if (cover) tile.append(cover)
    watch(tile)
    return tile
  }
  // One message's images as the service laid them out: the shown tiles, the last one saying how many more.
  // `at` names where the first one stands among the conversation's images, for the viewer.
  function galleryNode(chatId, g, at, old) {
    const sig = JSON.stringify([g.items.map(i => i.ref), g.cols, g.shown, g.more])
    const kept = old?._gal?.get(at)
    if (kept && kept._sig === sig) return kept
    const box = node('div', 'pj-gal'); box.dataset.cols = String(g.cols); box._sig = sig
    g.items.slice(0, g.shown).forEach((item, i) => box.append(tileNode(chatId, item, g.cols, i === g.shown - 1 ? g.more : 0, at + ':' + i)))
    return box
  }
  // Every image of the conversation in the order of the page, with who sent it, when and from where.
  function imagesOf(chatId) {
    const g = groupOf(chatId), out = []
    const from = g?.platform === 'slack' ? 'Slack' : g?.platform === 'local' ? tr('本机', 'This computer') : g?.platform === 'wecom' ? tr('企业微信', 'WeCom') : tr('飞书', 'Feishu')
    const add = (key, gal, who, ts, where) => gal?.items?.forEach((item, i) => out.push({ at: key + ':' + i, ref: item.ref, name: item.name || '', who, ts, where: item.ref.startsWith('u:') ? tr('控制台', 'Console') : where }))
    for (const b of chatOf(chatId).blocks) {
      if (b.type === 'turn') {
        (b.asks || []).forEach((a, i) => add(keyOf(b) + ':a' + i, a.media, a.sender || tr('有人', 'Someone'), b.ts, from))
        add(keyOf(b) + ':s', b.sent, 'SintBot', b.endedAt || b.ts, tr('发到', 'Sent to the ') + word(NOUN, viewOf(chatId)?.noun || 'group') + tr('里', ''))
        add(keyOf(b) + ':n', b.named?.media, 'SintBot', b.endedAt || b.ts, tr('回答里提到的文件', 'Files the answer names'))
      } else add(keyOf(b), b.media, b.sender || (b.type === 'out' ? 'SintBot' : tr('有人', 'Someone')), b.ts, from)
    }
    return out
  }
  // One image over the page, with every other one of the conversation a key away. It opens to fit; a click, the wheel with
  // Ctrl or a pinch goes closer, a drag moves it. Closed, the page stands at the image last looked at.
  function lightbox(chatId, at, from) {
    const list = imagesOf(chatId), first = Math.max(0, list.findIndex(e => e.at === at))
    if (!list.length) return
    let i = first, start = 0, nat = null, scale = 1, x = 0, y = 0, fitted = true, wait = 0
    const box = node('div', 'pj-lb'), top = node('div', 'pj-lb-top'), mid = node('div', 'pj-lb-mid'), bot = node('div', 'pj-lb-bot')
    box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-label', tr('查看图片', 'Image viewer')); box.setAttribute('data-i18n-skip', ''); box.tabIndex = -1
    if (list.length === 1) box.dataset.one = ''
    const key = (icon, tip, run) => { const k = node('button', 'iconbtn'); k.type = 'button'; k.innerHTML = icon; k.title = tip; k.setAttribute('aria-label', tip); k.onclick = run; return k }
    const count = node('span', 'pj-lb-n'), name = node('span', 'pj-lb-name'), meta = node('span', 'pj-lb-meta'), keys = node('span', 'pj-lb-keys')
    const zoom = node('span', 'pj-lb-zoom'), pct = node('button', 'pj-lb-pct'); pct.type = 'button'
    const less = key(IC.minus, tr('缩小', 'Zoom out'), () => near(scale / 1.5)), more = key(IC.plus, tr('放大', 'Zoom in'), () => near(scale * 1.5))
    less.classList.add('sm'); more.classList.add('sm'); pct.onclick = () => fitted && fit() < .995 ? near(1) : reset()
    zoom.append(less, pct, more)
    const copy = key(IC.copy, tr('复制图片', 'Copy image'), () => void copyImage(chatId, list[i]))
    const show = key(IC.folder, revealWord(), () => void reveal(chatId, list[i]))
    const save = key(IC.download, tr('下载', 'Download'), () => void saveImage(chatId, list[i])), shut = key(IC.x, tr('关闭', 'Close'), () => close())
    copy.hidden = typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write
    keys.append(zoom, node('i'), ...(copy.hidden ? [] : [copy]), show, save, node('i'), shut); top.append(count, name, meta, keys)
    const turn = (side, icon, tip, d) => { const k = node('button', 'pj-lb-nav ' + side), cap = node('span', 'iconbtn'); k.type = 'button'; k.setAttribute('aria-label', tip); cap.innerHTML = icon; k.append(cap); k.onclick = () => go(i + d); return k }
    const prev = turn('l', IC.chevronLeft, tr('上一张', 'Previous'), -1), next = turn('r', IC.chevronRight, tr('下一张', 'Next'), 1)
    const img = node('img'), say = node('div', 'pj-lb-say'); img.draggable = false; say.hidden = true; mid.append(img, say)
    count.setAttribute('aria-live', 'polite'); box.append(top, prev, mid, next, bot)
    const ready = on => { for (const k of [pct, copy, save, ...(on ? [] : [less, more])]) k.disabled = !on }
    // ── how close ──
    const room = () => [mid.clientWidth, mid.clientHeight]
    const fit = () => { if (!nat) return 1; const [w, h] = room(), pad = innerWidth > 860 ? (list.length > 1 ? 144 : 48) : 24; return Math.min(1, Math.max(.02, Math.min((w - pad) / nat[0], (h - 48) / nat[1]))) }
    const place = () => {
      if (!nat) return
      const [w, h] = room(), iw = nat[0] * scale, ih = nat[1] * scale, mx = Math.max(0, (iw - w) / 2), my = Math.max(0, (ih - h) / 2)
      x = Math.min(mx, Math.max(-mx, x)); y = Math.min(my, Math.max(-my, y))
      img.style.width = iw + 'px'; img.style.height = ih + 'px'; img.style.transform = `translate(${Math.round(x - iw / 2)}px,${Math.round(y - ih / 2)}px)`
      mid.toggleAttribute('data-zoomed', !fitted); pct.textContent = Math.round(scale * 100) + '%'; pct.setAttribute('aria-label', tr('缩放 ', 'Zoom ') + pct.textContent)
      pct.title = fitted ? tr('按原大看', 'Actual size') : tr('放进窗口', 'Fit to window'); less.disabled = fitted; more.disabled = scale >= 8
    }
    const reset = () => { scale = fit(); x = y = 0; fitted = true; place() }
    // Closer or further around a point of the picture's room (its middle unless one is given), never smaller than it fits.
    const near = (to, px = 0, py = 0) => {
      if (!nat) return
      const least = fit(); to = Math.min(8, to)
      if (to <= least * 1.005) { reset(); return }
      x = px - (px - x) * to / scale; y = py - (py - y) * to / scale; scale = to; fitted = false; place()
    }
    const spot = e => { const r = mid.getBoundingClientRect(); return [e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2] }
    // ── which one ──
    const tell = text => { say.hidden = !text; say.replaceChildren(...(text ? [node('span', '', text)] : [])) }
    const details = e => {
      const n = weight.get(chatId + ':' + e.ref)
      meta.textContent = [e.name ? e.who : '', stamp(e.ts), e.where, nat ? nat[0] + ' × ' + nat[1] : '', n ? sizeText(n) : ''].filter(Boolean).join(' · '); meta.title = meta.textContent
    }
    const paint = (again = false) => {
      const e = list[i]
      ready(false); count.textContent = (i + 1) + ' / ' + list.length; count.hidden = list.length < 2
      name.textContent = e.name || e.who; name.title = e.name || ''; nat = null; details(e)
      prev.disabled = i === 0; next.disabled = i === list.length - 1; show.hidden = !(chatOf(chatId).canReveal && e.ref.startsWith('p:'))
      img.alt = e.name || tr('图片', 'Image')
      // The one before stays until this one is here; only a slow one is said to be coming.
      clearTimeout(wait); wait = setTimeout(() => { mid.dataset.s = 'load'; tell(tr('正在读取', 'Loading')) }, 200)
      const lost = () => {
        if (list[i] !== e || !box.isConnected) return
        clearTimeout(wait); mid.dataset.s = 'gone'; pct.textContent = '–'; pct.removeAttribute('aria-label'); tell(tr('这张图取不到了', 'This image could not be loaded'))
        const retry = node('button', 'btn', tr('重试', 'Try again')); retry.type = 'button'; retry.onclick = () => paint(true); say.append(retry)
      }
      imageOf(chatId, e.ref, again).then(url => {
        if (list[i] !== e || !box.isConnected) return
        img.onload = () => { if (list[i] !== e || !box.isConnected) return; clearTimeout(wait); delete mid.dataset.s; tell(''); nat = [img.naturalWidth || 1, img.naturalHeight || 1]; details(e); ready(true); reset() }
        img.onerror = lost; img.src = url
      }, lost)
      // The two beside it are read ahead.
      for (const d of [-1, 1]) { const n = list[i + d]; if (n) imageOf(chatId, n.ref).catch(() => {}) }
      strip()
    }
    // As many of the others as there is room for; the row stands still until the one looked at comes to its end. A wider gap: another message.
    const dots = new Map(), said = e => e.at.slice(0, e.at.lastIndexOf(':'))
    const strip = () => {
      if (list.length < 2) return
      const n = Math.min(list.length, Math.max(3, Math.min(17, Math.floor((innerWidth - (innerWidth > 860 ? 80 : 120)) / 66))))
      if (i < start + 1 || i > start + n - 2) start = i - (n >> 1)
      start = Math.max(0, Math.min(list.length - n, start))
      const row = []
      for (let k = start; k < start + n; k++) {
        let dot = dots.get(k)
        if (!dot) {
          const small = node('img'); small.alt = ''; dot = node('button', 'pj-lb-dot'); dot.type = 'button'; dot.setAttribute('aria-label', (k + 1) + ' / ' + list.length); dot.append(small); dot.onclick = () => go(k); dots.set(k, dot)
          imageOf(chatId, list[k].ref).then(url => { small.src = url }, () => {})
        }
        dot.toggleAttribute('data-gap', k > start && said(list[k]) !== said(list[k - 1]))
        if (k === i) dot.setAttribute('aria-current', 'true'); else dot.removeAttribute('aria-current')
        row.push(dot)
      }
      if (row.length !== bot.children.length || row.some((d, k) => bot.children[k] !== d)) bot.replaceChildren(...row)
    }
    const go = to => { if (to < 0 || to >= list.length || to === i) return; i = to; paint() }
    // ── hand and keys ──
    // One finger or the button held moves a picture that is closer than it fits; two fingers go closer; a flick at rest turns to the next.
    const hold = new Map(); let moved = false, apart = 0, begun = null
    const gap = () => { const [a, b] = [...hold.values()]; return Math.hypot(a[0] - b[0], a[1] - b[1]) }
    mid.onpointerdown = e => {
      if (e.button || e.ctrlKey || e.target.closest?.('.btn')) return
      hold.set(e.pointerId, spot(e)); try { mid.setPointerCapture(e.pointerId) } catch {}
      if (hold.size === 1) { moved = false; begun = { at: spot(e), on: e.target === img } } else { moved = true; apart = gap() }
    }
    mid.onpointermove = e => {
      const was = hold.get(e.pointerId); if (!was) return
      // The button came up where the page could not see it (a menu, another window): let go.
      if (e.pointerType === 'mouse' && !e.buttons) { hold.clear(); apart = 0; delete mid.dataset.drag; return }
      const now = spot(e); hold.set(e.pointerId, now)
      if (hold.size === 2) { const [a, b] = [...hold.values()], g = gap(); if (apart) near(scale * g / apart, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2); apart = g; return }
      if (!moved && Math.hypot(now[0] - begun.at[0], now[1] - begun.at[1]) < 4) return
      moved = true
      if (!fitted) { mid.dataset.drag = ''; x += now[0] - was[0]; y += now[1] - was[1]; place() }
    }
    const drop = e => {
      if (!hold.delete(e.pointerId)) return
      delete mid.dataset.drag; if (hold.size) return
      const now = spot(e), dx = now[0] - begun.at[0]
      if (e.type === 'pointercancel') { apart = 0; return }
      if (moved) { if (fitted && !apart && e.pointerType === 'touch' && Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(now[1] - begun.at[1])) go(i + (dx < 0 ? 1 : -1)) }
      // A click beside the picture closes; one on it goes closer there, and back.
      else if (!begun.on) close()
      else if (!fitted) reset()
      else { const f = fit(); near(f < .6 ? 1 : f * 2, ...now) }
      apart = 0
    }
    mid.onpointerup = drop; mid.onpointercancel = drop
    box.addEventListener('wheel', e => {
      e.preventDefault()
      if (e.ctrlKey || e.metaKey) near(scale * Math.exp(-e.deltaY * (e.deltaMode ? .1 : .01)), ...spot(e))
      else if (!fitted) { x -= e.deltaX; y -= e.deltaY; place() }
    }, { passive: false })
    // Safari and the desktop app report a trackpad pinch as gestures, not as the wheel.
    let base = 1
    box.addEventListener('gesturestart', e => { e.preventDefault(); base = scale })
    box.addEventListener('gesturechange', e => { e.preventDefault(); if (!hold.size) near(base * e.scale, ...spot(e)) })
    const onKey = e => {
      const run = { Escape: () => close(), ArrowLeft: () => go(i - 1), ArrowRight: () => go(i + 1), Home: () => go(0), End: () => go(list.length - 1),
        '+': () => near(scale * 1.5), '=': () => near(scale * 1.5), '-': () => near(scale / 1.5), 0: reset, 1: () => near(1) }[e.key]
      if (run && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); e.stopPropagation(); run(); return }
      if (e.key !== 'Tab') return
      const all = [...box.querySelectorAll('button:not(:disabled)')].filter(k => k.offsetParent), n = all.indexOf(document.activeElement)
      e.preventDefault(); e.stopPropagation(); all[(n < 0 ? (e.shiftKey ? all.length - 1 : 0) : n + (e.shiftKey ? -1 : 1) + all.length) % all.length]?.focus()
    }
    const resized = () => { if (fitted) reset(); else place(); strip() }
    const close = () => {
      clearTimeout(wait); box.remove(); document.removeEventListener('keydown', onKey, true); removeEventListener('resize', resized)
      // Its tile, or the last one of its message when it stands behind "+n".
      const tiles = i === first || chatId !== selected ? [] : [...page.flow.querySelectorAll('.pj-tile')], e = list[i]
      const to = tiles.find(t => t.dataset.at === e.at) || tiles.filter(t => t.dataset.at.startsWith(said(e) + ':')).pop()
      if (to) { to.scrollIntoView({ block: 'center' }); to.focus({ preventScroll: true }) } else if (from?.isConnected) from.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', onKey, true); addEventListener('resize', resized); document.body.append(box); paint(); box.focus()
  }
  async function saveImage(chatId, e) {
    try {
      const url = await imageOf(chatId, e.ref), a = node('a')
      const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }[(await (await fetch(url)).blob()).type] || ''
      a.href = url; a.download = e.name || 'image' + ext; document.body.append(a); a.click(); a.remove()
    } catch { toast(tr('这张图取不到了', 'This image could not be loaded'), 'err') }
  }
  // The clipboard takes PNG only: any other kind is drawn again as one. The promise goes in unread, as Safari asks.
  async function copyImage(chatId, e) {
    const png = async () => {
      const blob = await (await fetch(await imageOf(chatId, e.ref))).blob()
      if (blob.type === 'image/png') return blob
      const map = await createImageBitmap(blob), c = node('canvas'); c.width = map.width; c.height = map.height; c.getContext('2d').drawImage(map, 0, 0)
      return new Promise((done, fail) => c.toBlob(b => b ? done(b) : fail(new Error('no picture')), 'image/png'))
    }
    try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png() })]); toast(tr('图片已复制', 'Image copied'), 'ok') }
    catch { toast(tr('没能复制这张图，可以改用下载', 'Could not copy this image; download it instead'), 'err') }
  }
  // What stays in the box once a message went: the words typed and the files
  // added while it was on its way. Words that still begin with what was sent
  // lose that part; any other words stay whole.
  const pjAfterSend = (typed, sent, tray, keys) => ({
    text: typed === sent ? '' : sent && typed.startsWith(sent) ? typed.slice(sent.length).replace(/^\s+/, '') : typed,
    keep: tray.filter(item => !keys.has(item.key)),
    gone: tray.filter(item => keys.has(item.key)) })
  /* end pjAfterSend */
  function requestId() { const a = new Uint8Array(16); crypto.getRandomValues(a); return Array.from(a, b => b.toString(16).padStart(2, '0')).join('') }
  async function submit() {
    const chatId = selected, g = groupOf(chatId), st = chatOf(chatId)
    if (!g || st.sending || page.input.disabled) return
    const text = page.input.value, tray = trayOf(chatId)
    if (tray.some(item => item.state === 'up')) { toast(tr('附件还在上传，传完再发', 'Attachments are still uploading'), 'err'); return }
    if (tray.some(item => item.state === 'err')) { toast(tr('有附件没传上：点它重试，或者移除', 'An attachment did not upload: click it to try again, or remove it'), 'err'); return }
    const files = tray.map(item => item.id), keys = new Set(tray.map(item => item.key)), big = tooBig.get(chatId)
    const q = text.trimStart().startsWith('/') ? null : quotes.get(chatId) || null
    if (!text.trim() && !files.length) { if (q) { toast(tr('写一句话再发', 'Write something to send with the quote'), 'err'); page.input.focus() } return }
    // One key per submission: the same text, files and quote sent again after a failure land on the same line.
    const sig = text + '\u0000' + files.join(',') + '\u0000' + (q ? [q.who, q.when, q.whole, q.said].join('\u0000') : '')
    if (st.pendingText !== sig) { st.pendingText = sig; st.pendingId = requestId() }
    st.sending = true; page.send.disabled = true
    try {
      let where, posted = null
      const withFiles = { ...(files.length ? { files } : {}), ...(q ? { quote: { who: q.who, when: q.when, said: q.said, whole: q.whole === true } } : {}) }
      if (g.platform === 'local') where = (await api('/api/local/send', 'POST', { chatId, text, requestId: st.pendingId, ...withFiles })).where
      else {
        const r = await api('/api/groups/say', 'POST', { chatId, text: text.trim(), show: true, reply: true, requestId: st.pendingId, ...withFiles })
        where = r.sayInjected?.where; posted = r.sayInjected?.files || null; delete r.sayInjected   // one-time field: not part of the state
        S = r
      }
      st.pendingText = null
      if (q && quotes.get(chatId) === q) quotes.delete(chatId)
      if (big && tooBig.get(chatId) === big) tooBig.delete(chatId)
      const left = pjAfterSend(chatId === selected ? page.input.value : (drafts.get(chatId) ?? ''), text, trays.get(chatId) || [], keys)
      for (const item of left.gone) { item.xhr?.abort(); if (item.url) URL.revokeObjectURL(item.url) }
      if (left.keep.length) trays.set(chatId, left.keep); else trays.delete(chatId)
      if (left.text) drafts.set(chatId, left.text); else drafts.delete(chatId)
      if (chatId === selected) { if (page.input.value !== left.text) { page.input.value = left.text; page.grow() } paintTray() }
      const note = where && WHERE[where.state] ? WHERE[where.state](where) : ''
      if (posted?.failed > 0) toast(tr(posted.failed + ' 个附件没能发进' + word(NOUN, viewOf(chatId)?.noun || 'group') + '；模型照样能读到', posted.failed + (posted.failed === 1 ? ' attachment' : ' attachments') + ' could not be posted in the ' + word(NOUN, viewOf(chatId)?.noun || 'group') + '; the model can still read them'), 'err')
      else if (note) toast(note, 'ok')
    } catch (e) { toast(said(e), 'err') }
    finally {
      st.sending = false
      if (chatId === selected) { st.first = true; paintHead(); await load(chatId); page.input.focus() }
    }
  }

  // ── selection ──
  function remember(view) { try { sessionStorage.setItem('sbot-view', view) } catch {} }
  function open(chatId, { focus = true } = {}) {
    if (!enabled() || !groupOf(chatId)) return false
    style(); buildNav(); buildPage()
    if (typeof GP !== 'undefined' && GP.chatId && GP.chatId !== chatId && typeof gpClose === 'function') gpClose()
    if (selected && page) drafts.set(selected, page.input.value)
    const changed = selected !== chatId
    selected = chatId; unread.delete(chatId); remember('p:' + chatId)
    if (typeof showTab === 'function') showTab('project')
    const st = chatOf(chatId)
    if (changed) { page.col.replaceChildren(); st.nodes.clear(); st.first = true; page.keySig = ''; page.input.value = drafts.get(chatId) || ''; page.grow(); dropImages(chatId); unwatchAll() }
    paintNav(); paintHead(); paintFlow()
    void load(chatId)
    if (focus && !page.input.disabled) page.input.focus({ preventScroll: true })
    return true
  }
  function render() {
    style(); buildNav(); paintNav()
    if (!enabled()) return
    buildPage()
    if (selected && !groupOf(selected)) {
      // The open project was removed.
      chats.delete(selected); selected = ''
      if (page) { if (page.title) html(page.title, ''); if (page.meta) html(page.meta, ''); page.keys.replaceChildren(); page.keySig = ''; html(page.hold, ''); page.hold.hidden = true }
      if (pageOn() && typeof showTab === 'function') showTab('overview')
    }
    if (!restored && S) {
      restored = true
      let view = ''; try { view = sessionStorage.getItem('sbot-view') || '' } catch {}
      const all = groups()
      if (view.startsWith('p:') && groupOf(view.slice(2))) open(view.slice(2), { focus: false })
      else if (view && view !== 'project' && document.getElementById(view)?.classList.contains('tab')) { if (typeof showTab === 'function') showTab(view) }
      // An installation of local conversations alone opens on the first one.
      else if (!view && all.length && all.every(g => g.platform === 'local')) open(all[0].chatId, { focus: false })
    }
    if (selected && pageOn()) { paintHead(); paintFlow() }
  }
  function entered() {
    // The project page became the open tab again.
    if (!selected) return
    unread.delete(selected); paintNav(); paintHead()
    const st = chatOf(selected); st.first = st.first || false
    void load(selected)
  }
  new MutationObserver(() => { paintNav(); paintTable(); if (selected && pageOn()) { if (page) page.keySig = ''; paintHead(); paintFlow() } })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-lang'] })
  document.addEventListener('visibilitychange', () => { if (!document.hidden && selected && pageOn()) void load(selected) })

  return {
    render, open, entered, mountOverview,
    current: () => selected,
    // Tick: lamps in the sidebar, the open project's strip and keys.
    live() { if (!enabled()) return; if (selected && !groupOf(selected)) { render(); return } paintNav(); paintTable(); if (selected && pageOn()) { paintHead(); if (chats.get(selected)?.blocks.some(b => b.open)) paintFlow() } },
    // activity-update frames: a task of the open project changed, or one elsewhere ended.
    activity(frame) {
      if (!enabled() || !frame) return
      for (const row of frame.activity || []) {
        if (!row?.chatId) continue
        if (row.chatId === selected && pageOn()) refresh(selected)
        else {
          const st = chats.get(row.chatId); if (st) st.stale = true
          // After a reconnect every recent task arrives as changed: only one that ended just now is news.
          const ended = Number(row.endedAt) || 0, clockNow = Date.now() + (typeof svSkew === 'number' ? svSkew : 0)
          if (row.kind === 'done' && ended && clockNow - ended < 60e3 && groupOf(row.chatId)) { unread.add(row.chatId); paintNav() }
        }
      }
      if ((frame.removed || []).length && selected && pageOn()) refresh(selected)
    },
    // What a running task is saying: the part that changed since the last frame.
    said(frame) {
      if (!enabled() || !frame?.chatId || typeof frame.text !== 'string') return
      const st = chats.get(frame.chatId); if (!st || !st.loaded) return
      const b = st.blocks.find(x => x.type === 'turn' && x.open && x.id === frame.id), had = b ? b.reply || '' : ''
      // A frame that does not fit what is here (one was missed, or the task is not on the page yet): read the page again.
      if (!b || had.length < frame.at) { if (frame.chatId === selected && pageOn()) refresh(frame.chatId); else st.stale = true; return }
      b.reply = had.slice(0, frame.at) + frame.text
      if (b.reply.length !== frame.size) { if (frame.chatId === selected && pageOn()) refresh(frame.chatId); else st.stale = true }
      if (frame.chatId !== selected || !pageOn() || document.hidden) { st.stale = true; return }
      const el = st.nodes.get(keyOf(b))?.el, flow = page.flow
      if (!el?._live) { paintFlow(); return }
      const near = flow.scrollHeight - flow.scrollTop - flow.clientHeight < 120
      paintLive(el, b)
      if (near) flow.scrollTop = flow.scrollHeight
    },
    // A line was added to a conversation's record.
    conversation(event) {
      if (!enabled() || !event?.chatId) return
      if (event.chatId === selected && pageOn()) refresh(selected)
      else if (event.t === 'out' && groupOf(event.chatId)) { unread.add(event.chatId); paintNav() }
    },
    connected(value) { online = !!value; if (selected && pageOn()) paintFlow() },
    resync() { if (selected && pageOn()) void load(selected) },
    add: anchor => addMenu(anchor || null),
    // "Manage projects" from elsewhere: the open project, the first one, or adding one.
    manage() { const all = groups(); if (!all.length) addMenu(null); else open(groupOf(selected) ? selected : all[0].chatId) },
    remember,
  }
})()
