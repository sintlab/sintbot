'use strict'
// `sintbot image` (src/imagegen.js): what it asks the endpoint for, what it keeps, previews and sends.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const zlib = require('node:zlib')
const { runImageCommand, imageSize, pictureOf } = require('../src/imagegen')

const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-image-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d }

function png(w, h) {
  const crc = buf => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)) } return ~c >>> 0 }
  const chunk = (type, data) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.alloc((w * 3 + 1) * h)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

// A local endpoint: answers each request with `reply(req, body)` → { status, type, body }.
async function endpoint(t, reply) {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c)).on('end', () => {
      const body = Buffer.concat(chunks)
      seen.push({ url: req.url, headers: req.headers, body })
      const r = reply(req, body, seen.length)
      res.writeHead(r.status || 200, { 'content-type': r.type || 'text/event-stream' })
      res.end(r.body)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}`, seen }
}

const streamed = bytes => `event: keepalive\ndata: {}\n\nevent: image_generation.completed\ndata: ${JSON.stringify({ type: 'image_generation.completed', b64_json: bytes.toString('base64'), size: '1254x1254' })}\n\n`

function setup(t, url, extra = {}) {
  const project = tmp(t)
  const env = { SBOT_IMAGE_MODEL: 'gpt-image-2.6', SBOT_IMAGE_ENDPOINT: url, SBOT_PROJECT_DIR: project,
    ANTHROPIC_AUTH_TOKEN: 'sk-test-secret', SBOT_PLATFORM: 'feishu', ...extra }
  const lines = []
  const sent = []
  const previews = []
  const deps = { env, cwd: project, stdout: s => lines.push(s), platform: 'darwin', now: () => new Date(2026, 11, 29, 21, 5, 9),
    send: async rel => { sent.push(rel) },
    makePreview: async (src, dst) => { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); previews.push(dst); return dst } }
  return { project, env, lines, sent, previews, deps, text: () => lines.join('') }
}

test('reads the size of the pictures it keeps', () => {
  assert.deepEqual(imageSize(png(1672, 941)), { w: 1672, h: 941, ext: 'png' })
  const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffc0001108039004a803012200021101031101ffd9', 'hex')
  assert.deepEqual(imageSize(Buffer.concat([jpeg, Buffer.alloc(16)])), { w: 1192, h: 912, ext: 'jpg' })
  assert.equal(imageSize(Buffer.from('not a picture at all, not at all')), null)
})

test('a turn whose card cannot make pictures is told so, and nothing is asked', async t => {
  const lines = []
  assert.equal(await runImageCommand(['a cat'], { env: {}, stdout: s => lines.push(s) }), 2)
  assert.match(lines.join(''), /这一轮的模型卡不能出图/)
})

test('a picture is asked for as a stream, kept under generated/, previewed and sent to the group', async t => {
  const picture = png(1254, 1254)
  const ep = await endpoint(t, () => ({ body: streamed(picture) }))
  const s = setup(t, ep.url, { SBOT_IMAGE_SEND: '1' })
  assert.equal(await runImageCommand(['A single green leaf', 'on white', '--name', 'Leaf Poster!'], s.deps), 0)
  assert.equal(ep.seen.length, 1)
  assert.equal(ep.seen[0].url, '/v1/images/generations')
  assert.equal(ep.seen[0].headers.authorization, 'Bearer sk-test-secret')
  assert.deepEqual(JSON.parse(ep.seen[0].body), { model: 'gpt-image-2.6', prompt: 'A single green leaf on white', n: 1, stream: true, partial_images: 0, background: 'opaque' })
  const kept = path.join(s.project, 'generated', 'leaf-poster-20261229-210509.png')
  assert.deepEqual(fs.readFileSync(kept), picture)
  assert.deepEqual(s.sent, ['generated/leaf-poster-20261229-210509.png'])
  assert.deepEqual(s.previews, [path.join(s.project, 'generated', '.preview', 'leaf-poster-20261229-210509.jpg')])
  assert.match(s.text(), /^已生成 generated\/leaf-poster-20261229-210509\.png（1254×1254，\d+ KB，\d+ 秒），已发到群\n  预览 generated\/\.preview\/leaf-poster-20261229-210509\.jpg（只 Read 这张）\n$/)
})

test('a shape is asked as a size; several pictures go at once; nothing is sent without the send flag', async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(1536, 1024)) }))
  const s = setup(t, ep.url)
  assert.equal(await runImageCommand(['a lake', '--shape', 'landscape', '--count', '2'], s.deps), 0)
  assert.equal(ep.seen.length, 2)
  for (const r of ep.seen) assert.equal(JSON.parse(r.body).size, '1536x1024')
  for (const r of ep.seen) assert.equal(JSON.parse(r.body).background, 'opaque')
  assert.deepEqual(fs.readdirSync(path.join(s.project, 'generated')).filter(f => f.endsWith('.png')).sort(),
    ['image-20261229-210509-2.png', 'image-20261229-210509.png'])
  assert.deepEqual(s.sent, [])
  assert.ok(!s.text().includes('已发到'))
  // --no-send keeps it in the project even where the group would take it.
  const g = setup(t, ep.url, { SBOT_IMAGE_SEND: '1' })
  assert.equal(await runImageCommand(['a lake', '--no-send'], g.deps), 0)
  assert.deepEqual(g.sent, [])
})

test('an edit sends its references as bytes with the prompt, the model and the stream fields', async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(1024, 1024)) }))
  const s = setup(t, ep.url)
  const ref = png(64, 64)
  fs.writeFileSync(path.join(s.project, 'ref.png'), ref)
  assert.equal(await runImageCommand(['make the leaf red', '--ref', 'ref.png'], s.deps), 0)
  const r = ep.seen[0]
  assert.equal(r.url, '/v1/images/edits')
  assert.match(r.headers['content-type'], /^multipart\/form-data; boundary=/)
  const body = r.body.toString('latin1')
  for (const [k, v] of [['model', 'gpt-image-2.6'], ['prompt', 'make the leaf red'], ['n', '1'], ['stream', 'true'], ['partial_images', '0'], ['background', 'opaque']]) {
    assert.ok(body.includes(`name="${k}"\r\n\r\n${v}\r\n`), k)
  }
  assert.ok(body.includes('name="image[]"; filename="ref.png"\r\nContent-Type: image/png\r\n\r\n'))
  assert.ok(r.body.includes(ref), 'the reference goes up as it is')
  assert.ok(!body.includes(ref.toString('base64')))
})

test('a reference with a clear background goes up as JPEG on white', { skip: process.platform !== 'darwin' }, async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(1024, 1024)) }))
  const s = setup(t, ep.url), size = 40
  // A real RGBA picture, clear all over.
  const zlib = require('node:zlib'), chunk = (type, data) => { const len = Buffer.alloc(4), crc = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type), data]); len.writeUInt32BE(data.length); crc.writeUInt32BE(zlib.crc32(body) >>> 0); return Buffer.concat([len, body, crc]) }
  const head = Buffer.alloc(13); head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 6
  fs.writeFileSync(path.join(s.project, 'logo.png'), Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.alloc(size * (size * 4 + 1)))), chunk('IEND', Buffer.alloc(0))]))
  assert.equal(await runImageCommand(['on a mug', '--ref', 'logo.png'], s.deps), 0)
  assert.ok(ep.seen[0].body.toString('latin1').includes('filename="logo.jpg"\r\nContent-Type: image/jpeg'))
  assert.ok(!s.text().includes('参考图'), 'nothing to tell: it went as it should')
})

test('what the endpoint refuses is said in plain words, without the key', async t => {
  const ep = await endpoint(t, () => ({ status: 429, type: 'application/json', body: JSON.stringify({ error: { message: 'usage_limit_reached for sk-test-secret' } }) }))
  const s = setup(t, ep.url)
  assert.equal(await runImageCommand(['a cat'], s.deps), 1)
  assert.match(s.text(), /^生图失败：额度用完或请求太多，过一会儿再试：usage_limit_reached for …\n$/)
  assert.ok(!s.text().includes('sk-test-secret'))
  assert.deepEqual(fs.readdirSync(path.join(s.project, 'generated')), [])
  const missing = setup(t, ep.url)
  assert.equal(await runImageCommand(['a cat', '--ref', 'none.png'], missing.deps), 1)
  assert.match(missing.text(), /找不到参考图/)
  assert.equal(await runImageCommand(['a cat', '--shape', 'round'], missing.deps), 2)
  assert.equal(await runImageCommand(['a cat', '--count', '9'], missing.deps), 2)
})

test('a plain JSON answer and an error event are read as well', () => {
  const bytes = png(8, 8)
  assert.deepEqual(pictureOf({ type: 'application/json', bytes: Buffer.from(JSON.stringify({ data: [{ b64_json: bytes.toString('base64') }] })) }), bytes)
  assert.throws(() => pictureOf({ type: 'text/event-stream', bytes: Buffer.from('event: error\ndata: {"type":"error","message":"blocked"}\n\n') }), /接入地址没有出图：blocked/)
  assert.throws(() => pictureOf({ type: 'application/json', bytes: Buffer.from('{"data":[]}') }), /没有图片/)
  // One piece of JSON under a stream's content type (an edit answered whole, with its edit state).
  const whole = JSON.stringify({ created: 1, data: [{ b64_json: bytes.toString('base64'), encrypted_edit_state: 'gAAAA' }] }, null, 2)
  assert.deepEqual(pictureOf({ type: 'text/event-stream', bytes: Buffer.from(whole) }), bytes)
})

test('a preview that cannot be made does not send the model to the original', async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(32, 32)) }))
  const s = setup(t, ep.url)
  s.deps.makePreview = async () => { throw new Error('no sips') }
  assert.equal(await runImageCommand(['a cat'], s.deps), 0)
  assert.match(s.text(), /预览没做出来（no sips），不要改去 Read 原图/)
})

test('a send that fails costs the picture nothing', async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(32, 32)) }))
  const s = setup(t, ep.url, { SBOT_IMAGE_SEND: '1', SBOT_PLATFORM: 'slack' })
  s.deps.send = async () => { throw new Error('Slack 连接不可用') }
  assert.equal(await runImageCommand(['a cat'], s.deps), 0)
  assert.match(s.text(), /，没发到当前对话：Slack 连接不可用\n/)
})

test('the key never reaches what the command says, even from a streamed error', async t => {
  const ep = await endpoint(t, () => ({ body: 'event: error\ndata: {"type":"error","message":"bad key sk-test-secret"}\n\n' }))
  const s = setup(t, ep.url)
  assert.equal(await runImageCommand(['a cat'], s.deps), 1)
  assert.ok(!s.text().includes('sk-test-secret'))
  assert.match(s.text(), /接入地址没有出图：bad key …/)
})

test('a partial picture in a stream is never kept, and an error after it wins', () => {
  const part = png(4, 4), full = png(16, 16)
  const text = `data: ${JSON.stringify({ type: 'image_generation.partial_image', b64_json: part.toString('base64') })}\n\n` +
    `data: ${JSON.stringify({ type: 'image_generation.completed', b64_json: full.toString('base64') })}\n\ndata: [DONE]\n\n`
  assert.deepEqual(pictureOf({ type: 'text/event-stream', bytes: Buffer.from(text.replace(/\n/g, '\r\n')) }), full)
  assert.throws(() => pictureOf({ type: 'text/event-stream', bytes: Buffer.from(text + 'data: {"type":"error","message":"moderation"}\n\n') }), /moderation/)
})

test('an address in place of the picture is not followed', async t => {
  const ep = await endpoint(t, req => ({ type: 'application/json', body: JSON.stringify({ data: [{ url: `http://${req.headers.host}/pic.png` }] }) }))
  const s = setup(t, ep.url, { SBOT_IMAGE_SEND: '1' })
  assert.equal(await runImageCommand(['a cat'], s.deps), 1)
  assert.equal(ep.seen.length, 1, 'nothing else was asked for')
  assert.deepEqual(s.sent, [])
  assert.match(s.text(), /只给了图片链接/)
})

test('a clear background is asked for by name', async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(32, 32)) }))
  const s = setup(t, ep.url)
  assert.equal(await runImageCommand(['a sticker', '--transparent'], s.deps), 0)
  assert.equal(JSON.parse(ep.seen[0].body).background, 'transparent')
})

test('the key goes only where the turn was started, the local proxy of a card that cannot see included', async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(32, 32)) }))
  // What the executor's environment holds for a card with vision off: its requests go through this machine.
  const { buildEnv } = require('../src/agent/claudecode'), { proxyBaseFor } = require('../src/agent/visionproxy')
  const card = { baseUrl: ep.url, apiKey: 'sk-test-secret', vision: false }
  const turn = buildEnv(card, proxyBaseFor(45678, card.baseUrl), { SBOT_IMAGE_MODEL: 'gpt-image-2.6', SBOT_IMAGE_ENDPOINT: ep.url })
  assert.notEqual(turn.ANTHROPIC_BASE_URL, ep.url)
  const from = env => Object.fromEntries(['ANTHROPIC_BASE_URL', 'SBOT_IMAGE_TURN_BASE'].map(k => [k, env[k]]))
  const s = setup(t, ep.url, { ...from(turn), SBOT_IMAGE_NO_LOOK: '1' })
  assert.equal(await runImageCommand(['a cat'], s.deps), 0)
  // Settings moved the turn elsewhere after it started: the key in the environment may be another's.
  const moved = setup(t, ep.url, { ...from(turn), ANTHROPIC_BASE_URL: 'https://elsewhere.example' })
  assert.equal(await runImageCommand(['a cat'], moved.deps), 2)
  assert.equal(ep.seen.length, 1)
  assert.equal('SBOT_IMAGE_TURN_BASE' in buildEnv(card), false)
})

test('an endpoint that refuses the background is asked once more without it', async t => {
  let n = 0
  const ep = await endpoint(t, () => (++n === 1 ? { status: 400, type: 'application/json', body: '{"error":{"message":"Unknown parameter: background"}}' } : { body: streamed(png(32, 32)) }))
  const s = setup(t, ep.url)
  assert.equal(await runImageCommand(['a cat'], s.deps), 0)
  assert.equal(ep.seen.length, 2)
  assert.ok(!('background' in JSON.parse(ep.seen[1].body)))
  // A clear one that cannot be had is said, never handed over as another picture.
  n = 0
  const clear = setup(t, ep.url)
  assert.equal(await runImageCommand(['a sticker', '--transparent'], clear.deps), 1)
  assert.match(clear.text(), /出不了透明底/)
  assert.equal(ep.seen.length, 3)
})

test('a key cut off at the end of a long error is not told either', async t => {
  const ep = await endpoint(t, () => ({ body: `event: error\ndata: ${JSON.stringify({ type: 'error', message: 'x'.repeat(152) + 'sk-test-secret' })}\n\n` }))
  const s = setup(t, ep.url)
  assert.equal(await runImageCommand(['a cat'], s.deps), 1)
  assert.ok(!s.text().includes('sk-test'))
})

test('a send that is not confirmed is not said to have failed', async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(32, 32)) }))
  const s = setup(t, ep.url, { SBOT_IMAGE_SEND: '1' })
  s.deps.send = async () => { throw new Error('发送结果未确认，请勿自动重试') }
  assert.equal(await runImageCommand(['a cat'], s.deps), 0)
  assert.match(s.text(), /，发到群的结果没确认（发送结果未确认，请勿自动重试），不要重发，回复里说图存在哪\n/)
})

test('a reference comes only from the project or this conversation\'s folders of received files', async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(32, 32)) }))
  const s = setup(t, ep.url)
  const outside = tmp(t)
  fs.writeFileSync(path.join(outside, 'secret-shot.png'), png(8, 8))
  assert.equal(await runImageCommand(['the same picture', '--ref', path.join(outside, 'secret-shot.png')], s.deps), 1)
  assert.match(s.text(), /参考图要在项目目录里（或本对话收到的附件里）/)
  // A link inside the project that points out of it is judged by where it points.
  fs.symlinkSync(path.join(outside, 'secret-shot.png'), path.join(s.project, 'link.png'))
  assert.equal(await runImageCommand(['the same picture', '--ref', 'link.png'], s.deps), 1)
  assert.equal(ep.seen.length, 0, 'nothing went up')
  // The conversation's folder of files from the console is one it may use.
  const attach = tmp(t)
  fs.writeFileSync(path.join(attach, 'from-console.png'), png(8, 8))
  s.env.SBOT_ATTACH_DIR = attach
  assert.equal(await runImageCommand(['the same picture', '--ref', path.join(attach, 'from-console.png')], s.deps), 0)
  assert.equal(ep.seen.length, 1)
  // A file of the project whose name starts with two dots is the project's.
  fs.writeFileSync(path.join(s.project, '..cover.png'), png(8, 8))
  assert.equal(await runImageCommand(['the same picture', '--ref', '..cover.png'], s.deps), 0)
})

test('nothing is written through a link that leads out of the project', async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(32, 32)) }))
  for (const link of ['generated', 'generated/.preview']) {
    const s = setup(t, ep.url), outside = tmp(t)
    if (link !== 'generated') fs.mkdirSync(path.join(s.project, 'generated'))
    fs.symlinkSync(outside, path.join(s.project, link), 'dir')
    assert.equal(await runImageCommand(['a cat'], s.deps), 1, link)
    assert.match(s.text(), /指向别的文件夹/)
    assert.deepEqual(fs.readdirSync(outside).filter(f => f !== '.preview'), [])
  }
  assert.equal(ep.seen.length, 0, 'nothing was asked for')
})

test('a preview is never larger than the picture, and a card that cannot see gets none', async t => {
  const ep = await endpoint(t, () => ({ body: streamed(png(300, 200)) }))
  const s = setup(t, ep.url)
  let asked = null
  s.deps.makePreview = async (src, dst, opts) => { asked = opts; return dst }
  assert.equal(await runImageCommand(['a cat'], s.deps), 0)
  assert.equal(asked.longest, 300)
  const blind = setup(t, ep.url, { SBOT_IMAGE_NO_LOOK: '1' })
  assert.equal(await runImageCommand(['a cat'], blind.deps), 0)
  assert.deepEqual(blind.previews, [])
  assert.ok(!blind.text().includes('预览'))
})

test('pictures of two types in one second keep names of their own, previews included', async t => {
  let n = 0
  const jpeg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000ffc0001108002000200301220002110103110100ffd9', 'hex'), Buffer.alloc(16)])
  const ep = await endpoint(t, () => ({ body: streamed(++n === 1 ? png(32, 32) : jpeg) }))
  const s = setup(t, ep.url)
  assert.equal(await runImageCommand(['a cat', '--count', '2'], s.deps), 0)
  const kept = fs.readdirSync(path.join(s.project, 'generated')).filter(f => !f.startsWith('.')).sort()
  assert.equal(kept.length, 2)
  assert.notEqual(kept[0].replace(/\.[^.]+$/, ''), kept[1].replace(/\.[^.]+$/, ''))
  assert.equal(new Set(s.previews).size, 2)
})

test('a refused connection says why, not just its error class', async t => {
  const s = setup(t, 'https://gw.example')
  s.deps.post = async () => { const e = new AggregateError([Object.assign(new Error(''), { code: 'ECONNREFUSED' })]); e.message = ''; throw e }
  assert.equal(await runImageCommand(['a cat'], s.deps), 1)
  assert.match(s.text(), /连不上接入地址：ECONNREFUSED/)
})
