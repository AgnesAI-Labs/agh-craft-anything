'use strict'
// agh-craft-anything — MCP server launcher (stdio) for the local craft-anything CLI.
//
// This is the entry point declared in mcp.json. It resolves the local
// `craft-anything-cli` binary, reads <root>/mode.json and starts the proxy in
// scripts/mcp-bridge.cjs, which owns the CLI child: bridge.json allowlist
// filtering, notifications/tools/list_changed, in-place child swap on a mode
// change and mcp.state.json bookkeeping.
//
// If the CLI is not installed yet the process stays a valid (empty) MCP server
// instead of exiting: `initialize` is answered, `tools/list` returns no tools and
// `tools/call` returns a readable error telling the user to run craft_install.
// AGH therefore keeps booting and the tools appear after the CLI exists and the
// plugin (or its MCP session) reloads.

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SERVER_NAME = 'craft'
const SERVER_VERSION = '0.7.3'
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'

function home() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir()
}

function installRoot() {
  return process.env.CRAFT_ANYTHING_ROOT || path.join(home(), '.agh', 'plugins-data', 'craft-anything')
}

function exeName() {
  return process.platform === 'win32' ? 'craft-anything-cli.exe' : 'craft-anything-cli'
}

function resolveCli(root) {
  const exe = exeName()
  const candidates = [process.env.CRAFT_ANYTHING_CLI, path.join(root, 'bin', exe)]
  const seen = new Set(candidates.filter(Boolean))
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(root, entry.name, exe)
      if (!seen.has(candidate)) candidates.push(candidate)
    }
  } catch { /* root may not exist yet */ }
  for (const candidate of candidates) {
    try {
      if (candidate && fs.statSync(candidate).isFile()) return candidate
    } catch { /* keep looking */ }
  }
  return null
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function readMode(root) {
  const value = readJson(path.join(root, 'mode.json'))
  return value && value.mode === 'deep' ? 'deep' : 'clean'
}

function readExtraEnv(root) {
  const value = readJson(path.join(root, 'env.json'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value
}

function probeModeFlags(cli, root, stateFile) {
  let mtimeMs = 0
  try {
    mtimeMs = fs.statSync(cli).mtimeMs
  } catch { /* unreadable CLI is treated as unprobed */ }
  const previous = readJson(stateFile)
  if (previous && previous.cli === cli && previous.cliMtimeMs === mtimeMs && typeof previous.modeFlags === 'boolean') {
    return { modeFlags: previous.modeFlags, version: previous.version || null }
  }
  let modeFlags = true
  let version = null
  try {
    const probe = spawnSync(cli, ['--version'], { encoding: 'utf8', timeout: 4000 })
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(`${probe.stdout || ''} ${probe.stderr || ''}`)
    if (match) {
      version = match[0]
      modeFlags = Number(match[1]) > 0 || Number(match[2]) >= 4
    }
  } catch { /* older CLIs may not answer --version; keep the flags */ }
  return { modeFlags, version }
}

function writeLine(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  } catch { /* stdout closed */ }
}

// Minimal MCP server used while the CLI is absent: the session stays valid and
// every call explains what is missing. Nothing here claims a tool exists.
function runMissingCliServer(root) {
  const missing =
    `craft-anything-cli not found under ${root} and CRAFT_ANYTHING_CLI is unset. ` +
    'Run the craft_install tool (or install the CLI manually), then reload the plugin.'
  process.stderr.write(`[agh-craft-anything] ${missing}\n`)

  const handle = (message) => {
    if (!message || typeof message !== 'object' || message.id === undefined || message.id === null) return
    if (message.method === 'initialize') {
      const requested = message.params && typeof message.params.protocolVersion === 'string'
        ? message.params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION
      writeLine({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      })
      return
    }
    if (message.method === 'tools/list') {
      writeLine({ jsonrpc: '2.0', id: message.id, result: { tools: [] } })
      return
    }
    if (message.method === 'tools/call') {
      writeLine({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: missing },
      })
      return
    }
    if (message.method === 'ping') {
      writeLine({ jsonrpc: '2.0', id: message.id, result: {} })
      return
    }
    writeLine({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `Method not found: ${message.method}` },
    })
  }

  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line) {
        try {
          handle(JSON.parse(line))
        } catch {
          process.stderr.write('[agh-craft-anything] ignored a non-JSON line from the client\n')
        }
      }
      newline = buffer.indexOf('\n')
    }
  })
  process.stdin.on('end', () => process.exit(0))
}

function main() {
  const root = installRoot()
  const stateFile = path.join(root, 'mcp.state.json')
  const cli = resolveCli(root)
  if (!cli) {
    runMissingCliServer(root)
    return
  }

  const mode = readMode(root)
  const extraEnv = readExtraEnv(root)
  const { modeFlags, version } = probeModeFlags(cli, root, stateFile)
  let cliMtimeMs = 0
  try {
    cliMtimeMs = fs.statSync(cli).mtimeMs
  } catch { /* ignore */ }

  const extraArgs = (process.env.CRAFT_ANYTHING_MCP_ARGS || '').split(/\s+/).filter(Boolean)
  const argv = ['mcp'].concat(extraArgs)
  if (modeFlags) argv.push(mode === 'deep' ? '--deep' : '--clean-room')

  const bridge = require('./mcp-bridge.cjs')
  if (bridge && typeof bridge.start === 'function') {
    bridge.start({ cli, root, mode, argv, env: extraEnv, meta: { cli, cliMtimeMs, modeFlags, version } })
    return
  }
  const child = require('node:child_process').spawn(cli, argv, {
    stdio: 'inherit',
    windowsHide: true,
    env: Object.assign({}, process.env, extraEnv),
  })
  try {
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(stateFile, JSON.stringify(Object.assign({ mode, args: argv, pid: child.pid, startedAt: new Date().toISOString() }, { cli, cliMtimeMs, modeFlags, version })))
  } catch { /* state is advisory */ }
  child.on('error', (error) => {
    process.stderr.write(`[agh-craft-anything] cannot start ${cli}: ${error.message}\n`)
    process.exit(1)
  })
  child.on('exit', (code, signal) => process.exit(code === null ? (signal ? 1 : 0) : code))
}

main()
