'use strict'
// Where a local tool server listens. POSIX: the socket file as given.
// Windows has no Unix sockets in a temp directory for this purpose: the same
// path names a named pipe instead, derived from it so the server and every
// client that was handed the path reach the same pipe.
const { createHash } = require('node:crypto')

function ipcPath(socketPath, platform = process.platform) {
  if (platform !== 'win32') return socketPath
  const id = createHash('sha256').update(String(socketPath).toLowerCase()).digest('hex').slice(0, 24)
  return `\\\\.\\pipe\\sintbot-${id}`
}

module.exports = { ipcPath }
