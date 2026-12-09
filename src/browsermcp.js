'use strict'
// The browser server of a turn, as the executor starts it:
//   node browsermcp.js --handle=<file> -- <chrome-devtools-mcp entry> <its arguments…>
// It runs the tool as its child and passes the MCP messages (one JSON message
// a line, both ways) through unchanged, except that before a tool call it
// wakes the robot browser (src/botbrowserjob.js). Listing the tools needs no
// browser, so a turn that never uses it never starts it. When the browser
// cannot be woken the call is answered here with a tool error saying why,
// instead of the tool's own "could not connect".
const { spawn } = require('node:child_process')

// What the model is told when the browser cannot be used.
const WHY = {
  off: 'The robot browser is turned off in the console settings, so the browser tool cannot be used now.',
  foreign: 'Another program is using the robot browser\'s port, so the browser tool cannot be used now. Tell the person; they can check it in the console settings.',
  start: 'The robot browser did not start in time. Try the call again in a moment.',
  moved: 'The robot browser has moved to a new address since this turn started, so the browser tool cannot be used in this turn. It works again from the next message.',
}

// The relay: `send` writes a line to the tool, `reply` a line back to the
// executor, `wake` wakes the browser. Lines are handled in order; a tool
// call waits for the wake and everything after it waits behind it. `url`:
// the address the tool was started with; a browser woken at another one
// (turned off and on again at a new port during the turn) is not this tool's,
// and whatever listens at the old one is not trusted.
function createRelay({ wake, send, reply, log = () => {}, url = '' }) {
  let chain = Promise.resolve()
  function handle(line) {
    chain = chain.then(async () => {
      let msg = null
      try { msg = JSON.parse(line) } catch {}
      const calls = (Array.isArray(msg) ? msg : [msg]).filter(m => m && typeof m === 'object' && m.method === 'tools/call' && m.id !== undefined)
      if (calls.length) {
        let woke
        try { woke = await wake() } catch (error) { log(`wake failed: ${error?.message || error}`); woke = { ok: false, reason: 'start' } }
        if (woke?.ok && url && woke.url !== url) woke = { ok: false, reason: 'moved' }
        if (!woke?.ok) {
          const text = WHY[woke?.reason] || WHY.start
          for (const m of calls) reply(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }], isError: true } }))
          // A batch with calls in it is answered for the calls only; nothing of it goes on.
          return
        }
      }
      send(line)
    })
    return chain
  }
  return { handle, idle: () => chain }
}

// Splits a stream into lines and hands each one on, keeping the last partial one.
function lines(stream, onLine) {
  let buf = ''
  stream.setEncoding('utf8')
  stream.on('data', chunk => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) onLine(line) }
  })
  return () => { const rest = buf; buf = ''; if (rest.trim()) onLine(rest) }
}

function main(argv = process.argv.slice(2)) {
  const cut = argv.indexOf('--')
  const own = cut < 0 ? argv : argv.slice(0, cut)
  const tool = cut < 0 ? [] : argv.slice(cut + 1)
  const handle = (own.find(a => a.startsWith('--handle=')) || '').slice('--handle='.length)
  if (!handle || !tool.length) { process.stderr.write('usage: browsermcp.js --handle=<file> -- <tool entry> [arguments…]\n'); process.exit(2) }
  const job = require('./botbrowserjob')
  const url = (tool.find(a => a.startsWith('--browserUrl=')) || '').slice('--browserUrl='.length).replace(/\/+$/, '')
  const child = spawn(process.execPath, tool, { stdio: ['pipe', 'pipe', 'inherit'] })
  const out = line => process.stdout.write(line + '\n')
  const relay = createRelay({ wake: () => job.wake(handle), send: line => { if (!child.stdin.destroyed) child.stdin.write(line + '\n') }, reply: out,
    log: message => process.stderr.write(`[sintbot browser] ${message}\n`), url })
  const flushOut = lines(child.stdout, out)
  child.stdout.on('end', flushOut)
  const flushIn = lines(process.stdin, line => relay.handle(line))
  process.stdin.on('end', () => { flushIn(); relay.idle().then(() => child.stdin.end()) })
  child.stdin.on('error', () => {})
  // 'close': the tool has exited and its output is all passed on.
  child.on('close', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); setImmediate(() => process.exit()) })
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { try { child.kill(sig) } catch {} })
}

if (require.main === module) main()

// FILE: the script the executors start (src/botbrowser.js names it in a turn's settings).
module.exports = { createRelay, lines, main, WHY, FILE: __filename }
