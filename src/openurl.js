'use strict'
// Opening a web address or a local page in the default browser.
// macOS: `open`. Windows: rundll32's FileProtocolHandler, which takes the
// address as one argument (cmd's `start` would cut it at `&` or `^`). Other
// systems: `xdg-open`.
function openCommand(target, platform = process.platform) {
  if (platform === 'darwin') return { file: 'open', args: [target] }
  if (platform === 'win32') return { file: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', target] }
  return { file: 'xdg-open', args: [target] }
}

// Detached and silent; returns the child, or null when it could not start
// (the caller has already printed the address).
function openInBrowser(target, { spawn = require('node:child_process').spawn, platform = process.platform } = {}) {
  const { file, args } = openCommand(target, platform)
  try {
    const child = spawn(file, args, { stdio: 'ignore', detached: true, windowsHide: true })
    child.on?.('error', () => {})
    child.unref?.()
    return child
  } catch { return null }
}

// A file shown selected in its folder: Finder on macOS, Explorer on Windows,
// the folder in the default file manager elsewhere.
function revealCommand(file, platform = process.platform) {
  if (platform === 'darwin') return { file: 'open', args: ['-R', file] }
  if (platform === 'win32') return { file: 'explorer.exe', args: ['/select,' + file] }
  return { file: 'xdg-open', args: [require('node:path').dirname(file)] }
}
function revealFile(target, { spawn = require('node:child_process').spawn, platform = process.platform } = {}) {
  const { file, args } = revealCommand(target, platform)
  try {
    const child = spawn(file, args, { stdio: 'ignore', detached: true, windowsHide: true })
    child.on?.('error', () => {})
    child.unref?.()
    return child
  } catch { return null }
}

module.exports = { openCommand, openInBrowser, revealCommand, revealFile }
