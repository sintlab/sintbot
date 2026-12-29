'use strict'
// `sintbot image`: the pictures a Claude Code turn makes at the endpoint of its model card, through the OpenAI image
// interface (/v1/images/generations, /v1/images/edits). The engine gives a turn whose card offers it (the core's
// endpoint_step `images`, ABI 70) SBOT_IMAGE_MODEL, SBOT_IMAGE_ENDPOINT and SBOT_PROJECT_DIR, plus SBOT_IMAGE_SEND
// when the conversation takes the picture; the key is the turn's own (ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY).
// What the model is told is the core's; this file asks, keeps, previews and sends.
//
// Light on the wire and on the conversation:
//   · every request streams with no partial images: a streamed answer carries the picture alone, while a plain one
//     may carry an edit state as large as the picture beside it;
//   · references go up as bytes (multipart, not base64), cut to 2048 px first when larger or over 2 MB;
//   · the model reads a 512 px JPEG preview, never the original (a picture read into a conversation is sent again
//     with every later request);
//   · in a group the command sends the original itself, so the model does not spend a step on it.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')
const crypto = require('node:crypto')
const { parseArgs } = require('node:util')
const { execFile } = require('node:child_process')
const { proxyFromEnv, noProxyFromEnv, shouldBypass, TunnelAgent } = require('./core/proxy')

const SHAPES = { square: '1024x1024', landscape: '1536x1024', portrait: '1024x1536' }
const MAX_COUNT = 4
const REQUEST_MS = 5 * 60_000
const MAX_ANSWER_BYTES = 96 * 1024 * 1024
const MAX_REF_BYTES = 50 * 1024 * 1024
const REF_EDGE = 2048
const REF_PLAIN_BYTES = 2 * 1024 * 1024
const PREVIEW_EDGE = 512
const USAGE = 'image "<提示词>" [--ref <项目里的图片路径> …] [--shape square|landscape|portrait] [--count 1-4] [--transparent] [--name <英文短名>] [--no-send]\n'

class ImageError extends Error {}

// Width and height of a PNG, JPEG or WebP, or null.
function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null
  if (buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), ext: 'png' }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    for (let i = 2; i + 9 < buf.length;) {
      if (buf[i] !== 0xff) { i++; continue }
      const marker = buf[i + 1]
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5), ext: 'jpg' }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
      i += 2 + buf.readUInt16BE(i + 2)
    }
    return { w: 0, h: 0, ext: 'jpg' }
  }
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const kind = buf.toString('latin1', 12, 16)
    if (kind === 'VP8X' && buf.length >= 30) return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3), ext: 'webp' }
    if (kind === 'VP8 ' && buf.length >= 30) return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff, ext: 'webp' }
    if (kind === 'VP8L' && buf.length >= 25) { const b = buf.readUInt32LE(21); return { w: 1 + (b & 0x3fff), h: 1 + ((b >> 14) & 0x3fff), ext: 'webp' } }
    return { w: 0, h: 0, ext: 'webp' }
  }
  if (buf.toString('latin1', 0, 4) === 'GIF8') return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8), ext: 'gif' }
  return null
}

const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }

function mb(bytes) { return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB` }

function run(file, args, timeoutMs = 60_000, env = undefined) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, ...(env ? { env } : {}) }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim().split('\n')[0].slice(0, 160) || 'failed'))
      else resolve(String(stdout))
    })
  })
}

// The fixed script that scales a picture on Windows with the system's own drawing classes. Paths and numbers come
// through the environment, never through the command line, so no path can be read as PowerShell. Written as JPEG,
// a clear background as white.
const WINDOWS_RESIZE = `Add-Type -AssemblyName System.Drawing
$i = [System.Drawing.Image]::FromFile($env:SBOT_IMG_SRC)
try {
  $s = [Math]::Min(1.0, [double]$env:SBOT_IMG_EDGE / [Math]::Max($i.Width, $i.Height))
  $w = [Math]::Max(1, [int][Math]::Round($i.Width * $s)); $h = [Math]::Max(1, [int][Math]::Round($i.Height * $s))
  $b = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($b)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.Clear([System.Drawing.Color]::White)
  $g.DrawImage($i, 0, 0, $w, $h); $g.Dispose()
  $c = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  $p = New-Object System.Drawing.Imaging.EncoderParameters 1
  $p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]$env:SBOT_IMG_Q)
  $b.Save($env:SBOT_IMG_DST, $c, $p)
  $b.Dispose()
} finally { $i.Dispose() }
`

// Scale `src` to at most `edge` px into `dst`, a JPEG (a clear background as white). macOS: sips; Windows: the script
// above. Elsewhere it cannot.
async function resizeImage(src, dst, { edge, quality, platform = process.platform, env = process.env }) {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  if (platform === 'darwin') {
    await run('/usr/bin/sips', ['-Z', String(edge), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), src, '--out', dst])
  } else if (platform === 'win32') {
    const encoded = Buffer.from(WINDOWS_RESIZE, 'utf16le').toString('base64')
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], 60_000,
      { ...env, SBOT_IMG_SRC: src, SBOT_IMG_DST: dst, SBOT_IMG_EDGE: String(edge), SBOT_IMG_Q: String(quality) })
  } else {
    throw new Error('这台电脑上没有缩图工具')
  }
  if (!fs.existsSync(dst)) throw new Error('没有生成缩小后的文件')
}

// The small JPEG the model reads; a picture smaller than that is not made larger (`longest`: its longer side).
async function makePreview(src, dst, { platform = process.platform, longest = 0 } = {}) {
  await resizeImage(src, dst, { edge: longest > 0 ? Math.min(PREVIEW_EDGE, longest) : PREVIEW_EDGE, quality: 70, platform })
  return dst
}

// Where a reference may come from: the project, and this conversation's folders of files from the console and
// from its platform (what a limited conversation may read too), each by its real path. Nothing else on this
// computer goes up to the endpoint, whatever path the model writes.
function refAllowed(file, env) {
  return [env.SBOT_PROJECT_DIR, env.SBOT_ATTACH_DIR, env.SBOT_INBOX_DIR].filter(Boolean).some((root) => within(root, file))
}

// Whether a file or folder really is under `root`, links followed.
function within(root, file) {
  let rel
  try { rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(file)) } catch { return false }
  // `..cover.png` in the project is a file of it; only `..` itself or `../…` leaves it.
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

// Whether a picture's file can hold a clear background (its first bytes are enough to tell).
function mayBeClear(head, ext) {
  if (ext === 'png') return head[25] === 4 || head[25] === 6 || head.includes('tRNS', 0, 'latin1')
  return ext === 'webp' && (head.toString('latin1', 12, 16) === 'VP8L' || (head.toString('latin1', 12, 16) === 'VP8X' && (head[20] & 0x10) !== 0))
}

// A reference as it goes up: written again as JPEG, at most REF_EDGE px, when larger or over REF_PLAIN_BYTES (the
// endpoint makes pictures of about 1.6 megapixels; more only costs the upload) or when it may have a clear
// background: the endpoint lays such a picture on black, and dark words on it are gone from what the model sees; here
// it goes up on white. Where it cannot be written again it goes as it is.
async function prepareRef(file, tmpDir, { platform = process.platform, env = process.env } = {}) {
  let stat
  try { stat = fs.statSync(file) } catch { throw new ImageError(`找不到参考图：${file}`) }
  if (!refAllowed(file, env)) throw new ImageError(`参考图要在项目目录里（或本对话收到的附件里）：${file}`)
  if (!stat.isFile() || stat.size < 1 || stat.size > MAX_REF_BYTES) throw new ImageError(`参考图要是 50 MB 以内的图片文件：${file}`)
  const head = Buffer.alloc(Math.min(stat.size, 256 * 1024))
  const fd = fs.openSync(file, 'r'); try { fs.readSync(fd, head, 0, head.length, 0) } finally { fs.closeSync(fd) }
  const size = imageSize(head)
  if (!size || size.ext === 'gif') throw new ImageError(`参考图只收 PNG、JPEG、WebP：${file}`)
  const big = stat.size > REF_PLAIN_BYTES || Math.max(size.w, size.h) > REF_EDGE
  const clear = mayBeClear(head, size.ext)
  let asItIs = ''
  if (big || clear) {
    try {
      const out = path.join(tmpDir, crypto.randomBytes(6).toString('hex'))
      // Never larger than it is: one over 2 MB but within the edge is only written again, more compactly.
      const longest = Math.max(size.w, size.h)
      await resizeImage(file, out, { edge: longest > 0 ? Math.min(REF_EDGE, longest) : REF_EDGE, quality: 92, platform })
      return { name: path.basename(file).replace(/\.[^.]+$/, '') + '.jpg', type: MIME.jpg, bytes: fs.readFileSync(out) }
    } catch { asItIs = clear ? '参考图没能转成白底，按原图传：有透明的地方接入地址可能当成黑底，深色的字和图案会丢' : '参考图没能缩小，按原图传' }
  }
  return { name: path.basename(file), type: MIME[size.ext], bytes: fs.readFileSync(file), asItIs }
}

function multipart(fields, files) {
  const boundary = '----sintbot' + crypto.randomBytes(12).toString('hex')
  const parts = []
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`))
  }
  for (const f of files) {
    const filename = f.name.replace(/["\r\n]/g, '_')
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image[]"; filename="${filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.bytes, Buffer.from('\r\n'))
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` }
}

// One POST; the whole answer as bytes. Through the service's proxy unless the endpoint's host is excepted (the
// turn's own HTTPS_PROXY and NO_PROXY), the way the executor reaches the same endpoint.
function post(url, { headers, body }, { env = process.env, timeoutMs = REQUEST_MS } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const lib = target.protocol === 'http:' ? http : https
    const proxy = proxyFromEnv(env)
    const agent = target.protocol === 'https:' && proxy && !shouldBypass(target.hostname, noProxyFromEnv(env)) ? new TunnelAgent(proxy) : undefined
    const req = lib.request(target, { method: 'POST', headers: { ...headers, 'Content-Length': body.length }, ...(agent ? { agent } : {}) }, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (c) => { size += c.length; if (size > MAX_ANSWER_BYTES) req.destroy(new Error('回复太大')); else chunks.push(c) })
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, type: String(res.headers['content-type'] || ''), bytes: Buffer.concat(chunks) }) })
      res.on('error', (e) => { clearTimeout(timer); reject(e) })
    })
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs)
    req.on('error', (e) => { clearTimeout(timer); reject(e) })
    req.end(body)
  })
}

// Words an endpoint said, short enough to show. The key goes before the cut: half of one left at the end is still told.
const brief = (text, key, max) => String(text).split(key || '\u0000').join('…').replace(/\s+/g, ' ').slice(0, max)

// The picture in an answer: the event of a stream that carries it, or a plain JSON answer's first data item. Its bytes
// only: an address in place of them is not followed, since the endpoint would then choose what this machine fetches
// and posts in the conversation.
function pictureOf(answer, key = '') {
  const text = answer.bytes.toString('utf8')
  const items = []
  if (/event-stream/i.test(answer.type) || /^\s*(event|data):/m.test(text.slice(0, 200))) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n')
      if (!data || data === '[DONE]') continue
      try { items.push(JSON.parse(data)) } catch { /* not ours */ }
    }
  }
  // A plain JSON answer, also when it is labelled a stream: an endpoint may answer an edit in one piece whatever
  // was asked, under the stream's content type.
  if (!items.length) { try { items.push(JSON.parse(text)) } catch { /* not JSON */ } }
  // An error anywhere in the answer is the answer.
  for (const item of items) {
    const err = item && (item.error || (item.type === 'error' ? item : null))
    if (err) throw new ImageError(`接入地址没有出图：${brief(err.message || err.code || 'error', key, 160)}`)
  }
  // A partial picture is never the result; an event that says it completed comes before any other that holds one.
  const whole = items.filter((item) => item && !/partial/i.test(String(item.type || '')))
  const ordered = [...whole.filter((item) => /completed$/i.test(String(item.type || ''))), ...whole.filter((item) => !/completed$/i.test(String(item.type || '')))]
  for (const item of ordered) {
    const data = Array.isArray(item.data) ? item.data[0] : item
    if (data && typeof data.b64_json === 'string' && data.b64_json) return Buffer.from(data.b64_json, 'base64')
  }
  if (ordered.some((item) => (Array.isArray(item.data) ? item.data[0] : item)?.url)) throw new ImageError('接入地址只给了图片链接，没给图片本身，这里不去取')
  throw new ImageError('接入地址的回复里没有图片')
}

function failureOf(status, bytes, key) {
  let said = ''
  try { const j = JSON.parse(bytes.toString('utf8')); said = String((j.error && (j.error.message || j.error.code)) || j.message || '') } catch { said = '' }
  said = brief(said, key, 160)
  const why = status === 401 || status === 403 ? '接入地址不认这把 Key'
    : status === 404 ? '接入地址没有图像接口'
    : status === 429 ? '额度用完或请求太多，过一会儿再试'
    : status >= 500 ? `接入地址出错（HTTP ${status}）` : `接入地址拒绝了请求（HTTP ${status}）`
  return new ImageError(said ? `${why}：${said}` : why)
}

// One picture: generate, or edit with the references.
async function makeOne({ endpoint, model, key, prompt, size, clear, refs, env, post: postImpl = post }) {
  const base = endpoint.replace(/\/+$/, '')
  const auth = { Authorization: `Bearer ${key}`, 'User-Agent': `SintBot/${require('../package.json').version}`, Accept: 'text/event-stream, application/json' }
  // Said every time: left to itself the model often clears a plain background, and black words on it are lost on a dark page.
  const more = { ...(clear === null ? {} : { background: clear ? 'transparent' : 'opaque' }), ...(size ? { size } : {}) }
  const fields = { model, prompt, n: '1', stream: 'true', partial_images: '0', ...more }
  const request = refs.length
    ? (() => { const m = multipart(fields, refs); return { url: `${base}/v1/images/edits`, headers: { ...auth, 'Content-Type': m.type }, body: m.body } })()
    : { url: `${base}/v1/images/generations`, headers: { ...auth, 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify({ model, prompt, n: 1, stream: true, partial_images: 0, ...more })) }
  let answer
  try { answer = await postImpl(request.url, request, { env }) } catch (e) {
    // A refused connection on both address families comes as an AggregateError with no message of its own.
    const first = e && Array.isArray(e.errors) ? e.errors[0] : null
    const why = (e && (e.message || e.code)) || (first && (first.message || first.code)) || String(e)
    throw new ImageError(e && e.message === 'timeout' ? '接入地址 5 分钟没出图，已放弃' : `连不上接入地址：${brief(why, key, 120)}`)
  }
  // An endpoint that does not take the background is asked once more without it, unless a clear one is what was wanted.
  if (answer.status === 400 && more.background && /background/i.test(answer.bytes.toString('utf8'))) {
    if (clear) throw new ImageError('这个接入地址出不了透明底')
    return makeOne({ endpoint, model, key, prompt, size, clear: null, refs, env, post: postImpl })
  }
  if (answer.status !== 200) throw failureOf(answer.status, answer.bytes, key)
  return pictureOf(answer, key)
}

function stamp(date) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

function slugOf(name) {
  const s = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return s || 'image'
}

// Keep a picture under generated/ by a name no other picture has, whatever its type (so its preview's name is its
// own too). Written only if new: two commands in the same second never write over each other.
const PICTURE_EXTS = ['png', 'jpg', 'webp', 'gif']
function keepPicture(dir, base, ext, bytes) {
  for (let i = 1; i <= 100; i++) {
    const stem = `${base}${i === 1 ? '' : `-${i}`}`
    if (PICTURE_EXTS.some((e) => fs.existsSync(path.join(dir, `${stem}.${e}`)))) continue
    try { fs.writeFileSync(path.join(dir, `${stem}.${ext}`), bytes, { flag: 'wx' }); return `${stem}.${ext}` } catch (e) {
      if (e && e.code === 'EEXIST') continue
      throw e
    }
  }
  throw new Error('generated/ 里同名的图太多')
}

async function sendToConversation(rel, { env, project, send }) {
  if (send) return send(rel)
  if (env.SBOT_PLATFORM === 'slack') {
    await require('./slacktools').runSlackAction(['send-image', rel], { env, stdout: { write() {} } })
  } else {
    await require('./feishucli').runFeishuAction(['send-image', rel], { cwd: project, stdout: () => {}, stderr: () => {} })
  }
}

async function runImageCommand(args, deps = {}) {
  const env = deps.env || process.env
  const write = deps.stdout || ((s) => process.stdout.write(s))
  // Everything the command says goes through here: the card's key never reaches the model, whoever wrote it
  // (an endpoint's error, a stream's error event, a failed connection).
  const secret = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || ''
  const out = (text) => write(secret.length >= 8 ? String(text).split(secret).join('…') : String(text))
  const cwd = deps.cwd || process.cwd()
  const platform = deps.platform || process.platform
  const now = deps.now || (() => new Date())
  if (args.includes('--help') || args.includes('-h')) { out('用法：sintbot ' + USAGE); return 0 }
  let parsed
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      ref: { type: 'string', multiple: true }, shape: { type: 'string' }, count: { type: 'string' },
      name: { type: 'string' }, transparent: { type: 'boolean' }, 'no-send': { type: 'boolean' } } })
  } catch (e) { out(`用法：sintbot ${USAGE}`); return 2 }
  const prompt = parsed.positionals.join(' ').trim()
  const { values } = parsed
  const fail = (msg, code = 1) => { out(`生图失败：${msg}\n`); return code }
  const model = env.SBOT_IMAGE_MODEL, endpoint = env.SBOT_IMAGE_ENDPOINT, project = env.SBOT_PROJECT_DIR
  const key = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || ''
  if (!model || !endpoint || !project) return fail('这一轮的模型卡不能出图（只有接入地址提供图像接口的 Claude Code 模型卡能用）', 2)
  if (!key) return fail('这一轮没有模型卡的 Key', 2)
  // The key belongs with the address the turn was started on (the card's own, or the local proxy of a card that cannot
  // see). Settings Claude Code read later may have moved both: then the key is not this card's and is not sent.
  if (env.SBOT_IMAGE_TURN_BASE !== undefined && (env.ANTHROPIC_BASE_URL || '') !== env.SBOT_IMAGE_TURN_BASE) return fail('这一轮实际用的接入地址和模型卡上的不一样，没有把 Key 发过去', 2)
  if (!prompt) { out(`用法：sintbot ${USAGE}`); return 2 }
  if (values.shape !== undefined && !SHAPES[values.shape]) return fail('--shape 只能是 square、landscape 或 portrait', 2)
  const count = values.count === undefined ? 1 : Number(values.count)
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) return fail(`--count 是 1 到 ${MAX_COUNT}`, 2)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sintbot-image-'))
  try {
    let refs = []
    try { refs = await Promise.all((values.ref || []).map((r) => prepareRef(path.resolve(cwd, r), tmp, { platform, env }))) } catch (e) {
      return fail(e instanceof ImageError ? e.message : String(e && e.message || e))
    }
    for (const said of new Set(refs.map((r) => r.asItIs).filter(Boolean))) out(said + '\n')
    const dir = path.join(project, 'generated')
    // Kept in the project itself: a link there that leads out of it is not followed.
    try {
      fs.mkdirSync(dir, { recursive: true })
      for (const d of [dir, path.join(dir, '.preview')]) {
        if (fs.existsSync(d) && !within(project, d)) return fail(`项目里的 ${path.relative(project, d)} 指向别的文件夹，图没有出`)
      }
    } catch (e) { return fail(`建不了 generated/（${brief((e && e.message) || e, key, 120)}）`) }
    const base = `${slugOf(values.name)}-${stamp(now())}`
    const started = Date.now()
    const results = await Promise.allSettled(Array.from({ length: count }, () =>
      makeOne({ endpoint, model, key, prompt, size: values.shape ? SHAPES[values.shape] : '', clear: values.transparent === true, refs, env, ...(deps.post ? { post: deps.post } : {}) })))
    const send = env.SBOT_IMAGE_SEND === '1' && !values['no-send']
    const noun = env.SBOT_PLATFORM === 'slack' ? '当前对话' : '群'
    // A card with vision off is told not to look; no preview is made for it.
    const look = env.SBOT_IMAGE_NO_LOOK !== '1'
    let made = 0
    for (const r of results) {
      if (r.status === 'rejected') { out(`生图失败：${r.reason instanceof ImageError ? r.reason.message : String((r.reason && r.reason.message) || r.reason)}\n`); continue }
      const bytes = r.value
      const size = imageSize(bytes)
      if (!size) { out('生图失败：接入地址给的不是图片\n'); continue }
      let name
      try { name = keepPicture(dir, base, size.ext, bytes) } catch (e) {
        out(`生图失败：图出好了但存不进项目（${String((e && e.message) || e).slice(0, 120)}）\n`); continue
      }
      made++
      const rel = path.posix.join('generated', name)
      let sent = ''
      if (send) {
        try { await sendToConversation(rel, { env, project, send: deps.send }); sent = `，已发到${noun}` } catch (e) {
          const why = String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 120)
          // Sent but not confirmed (the platform may have it): never sent again by the model.
          sent = /未确认|unconfirmed|timeout|timed out|ETIMEDOUT|ECONNRESET|socket hang up/i.test(why)
            ? `，发到${noun}的结果没确认（${why}），不要重发，回复里说图存在哪`
            : `，没发到${noun}：${why}`
        }
      }
      const secs = Math.round((Date.now() - started) / 1000)
      out(`已生成 ${rel}（${size.w && size.h ? `${size.w}×${size.h}，` : ''}${mb(bytes.length)}，${secs} 秒）${sent}\n`)
      if (!look) continue
      const preview = path.join(dir, '.preview', name.replace(/\.[^.]+$/, '') + '.jpg')
      try {
        await (deps.makePreview || makePreview)(path.join(dir, name), preview, { platform, longest: Math.max(size.w, size.h) })
        out(`  预览 ${path.posix.join('generated', '.preview', path.basename(preview))}（只 Read 这张）\n`)
      } catch (e) {
        out(`  预览没做出来（${String((e && e.message) || e).slice(0, 80)}），不要改去 Read 原图，照提示词交付\n`)
      }
    }
    return made ? 0 : 1
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* left for the system */ }
  }
}

module.exports = { runImageCommand, imageSize, pictureOf, multipart, slugOf, SHAPES, PREVIEW_EDGE, USAGE, WINDOWS_RESIZE, MAX_COUNT, REQUEST_MS }
