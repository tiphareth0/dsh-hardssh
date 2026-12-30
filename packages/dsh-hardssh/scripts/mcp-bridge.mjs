#!/usr/bin/env node
/**
 * dsh-hardssh-mcp-bridge
 *
 * Use a stdio MCP server that lives on an SSH host as if it were a local
 * process. The CLI reads the host's descriptor file (URL + bearer token),
 * connects to the loopback bridge endpoint, asks it to start the remote
 * command, and relays local stdio to the remote process.
 *
 *   dsh-hardssh-mcp-bridge --host <alias> [--cwd <remoteDir>] -- <command> [args...]
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import WebSocket from 'ws'

const DESCRIPTOR_ENV = 'DSH_HARDSSH_MCP_BRIDGE_DESCRIPTOR'
const DEFAULT_DESCRIPTOR = join(homedir(), '.dsh', 'state', 'hardssh-mcp-bridge.json')

const USAGE = [
  'Usage: dsh-hardssh-mcp-bridge --host <alias> [--cwd <remoteDir>] [--descriptor <path>] -- <command> [args...]',
  '',
  'Starts a stdio MCP server on an SSH host through the running DSH host and',
  'bridges this process\'s stdin/stdout/stderr to it.',
  '',
  'Options:',
  '  --host <alias>        SSH host alias from the DSH host configuration (required)',
  '  --cwd <remoteDir>     remote working directory for the MCP server',
  '  --descriptor <path>   bridge descriptor file (default: ~/.dsh/state/hardssh-mcp-bridge.json)',
  '  --help                show this help',
  '',
  `Environment: ${DESCRIPTOR_ENV} overrides the descriptor path.`,
].join('\n')

/**
 * Parse the CLI arguments. Everything after `--` is the remote argv; an
 * unrecognized first positional argument also starts the remote argv.
 */
export function parseArgs(argv, env = process.env) {
  const options = {
    host: undefined,
    cwd: undefined,
    descriptorPath: env[DESCRIPTOR_ENV] || DEFAULT_DESCRIPTOR,
    command: [],
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--') {
      options.command.push(...argv.slice(index + 1))
      break
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      return options
    }
    if (arg === '--host') {
      options.host = argv[index + 1]
      index += 1
      continue
    }
    if (arg.startsWith('--host=')) {
      options.host = arg.slice('--host='.length)
      continue
    }
    if (arg === '--cwd') {
      options.cwd = argv[index + 1]
      index += 1
      continue
    }
    if (arg.startsWith('--cwd=')) {
      options.cwd = arg.slice('--cwd='.length)
      continue
    }
    if (arg === '--descriptor') {
      options.descriptorPath = argv[index + 1]
      index += 1
      continue
    }
    if (arg.startsWith('--descriptor=')) {
      options.descriptorPath = arg.slice('--descriptor='.length)
      continue
    }
    options.command.push(...argv.slice(index))
    break
  }
  if (options.help) return options
  if (typeof options.host !== 'string' || options.host.length === 0) {
    throw new Error('missing required --host <alias>')
  }
  if (typeof options.descriptorPath !== 'string' || options.descriptorPath.length === 0) {
    throw new Error('descriptor path must be a non-empty path')
  }
  if (options.command.length === 0) {
    throw new Error('missing remote command; put it after "--"')
  }
  return options
}

/** Read and validate the host-published descriptor file. */
export function readDescriptor(descriptorPath) {
  let raw
  try {
    raw = readFileSync(descriptorPath, 'utf8')
  } catch (error) {
    throw new Error(`cannot read bridge descriptor at ${descriptorPath}: ${error.message}. Is the DSH host running with dsh-hardssh?`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`bridge descriptor at ${descriptorPath} is not valid JSON: ${error.message}`)
  }
  if (parsed === null || typeof parsed !== 'object' || typeof parsed.url !== 'string' || typeof parsed.token !== 'string') {
    throw new Error(`bridge descriptor at ${descriptorPath} must contain string "url" and "token" fields`)
  }
  return parsed
}

function parseControlMessage(text) {
  try {
    const value = JSON.parse(text)
    return value !== null && typeof value === 'object' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Run one bridge session. Resolves with the process exit code; stdout carries
 * only remote stdout bytes, stderr carries remote stderr plus bridge errors.
 */
export function runBridge(options, descriptor) {
  return new Promise((resolve) => {
    let settled = false
    let exitCode = 0
    let remoteExited = false
    let remoteReportedError = false
    let stdinEnded = false
    let forceCloseTimer
    let stdinEndTimer
    const ws = new WebSocket(descriptor.url, {
      headers: { Authorization: `Bearer ${descriptor.token}` },
    })

    const cleanupStdin = () => {
      try {
        process.stdin.off('data', onStdinData)
        process.stdin.off('end', onStdinEnd)
        process.stdin.pause()
        process.stdin.destroy()
      } catch {
        // stdin may already be gone
      }
    }

    const finish = (code) => {
      if (settled) return
      settled = true
      if (stdinEndTimer !== undefined) {
        clearTimeout(stdinEndTimer)
        stdinEndTimer = undefined
      }
      if (Number.isInteger(code)) exitCode = code
      cleanupStdin()
      process.off('SIGINT', onSigint)
      process.off('SIGTERM', onSigterm)
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000)
      } catch {
        // already closed
      }
      // If the remote peer never completes the close handshake, do not hang.
      forceCloseTimer = setTimeout(() => {
        try { ws.terminate() } catch { /* already closed */ }
      }, 800)
      forceCloseTimer.unref?.()
      resolve(exitCode)
    }

    const sent = (payload) => {
      if (ws.readyState !== WebSocket.OPEN) return false
      try {
        ws.send(JSON.stringify(payload))
        return true
      } catch {
        return false
      }
    }

    function onStdinData(chunk) {
      if (ws.readyState !== WebSocket.OPEN) return
      try {
        ws.send(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), { binary: true })
      } catch {
        // close handler reports the failure
      }
    }

    function onStdinEnd() {
      // Half-close remote stdin so the MCP server can flush any in-flight
      // responses before exiting cleanly. If the remote process ignores EOF,
      // escalate to close after a short grace period so the CLI never hangs.
      stdinEnded = true
      sent({ type: 'stdin-end' })
      stdinEndTimer = setTimeout(() => {
        if (settled || remoteExited) return
        sent({ type: 'close' })
        finish(0)
      }, 1500)
      stdinEndTimer.unref?.()
    }

    const onSigint = () => { sent({ type: 'close' }); finish(130) }
    const onSigterm = () => { sent({ type: 'close' }); finish(143) }
    process.on('SIGINT', onSigint)
    process.on('SIGTERM', onSigterm)

    ws.on('open', () => {
      const init = { alias: options.host, argv: options.command }
      if (typeof options.cwd === 'string' && options.cwd.length > 0) init.cwd = options.cwd
      ws.send(JSON.stringify(init))
      process.stdin.on('data', onStdinData)
      process.stdin.on('end', onStdinEnd)
      process.stdin.resume()
    })

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
        process.stdout.write(bytes)
        return
      }
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
      const message = parseControlMessage(text)
      if (message === undefined) return
      if (message.type === 'stderr' && typeof message.data === 'string') {
        process.stderr.write(Buffer.from(message.data, 'base64'))
      } else if (message.type === 'exit') {
        remoteExited = true
        if (typeof message.code === 'number') exitCode = message.code
        else if (message.code === null) exitCode = 0
        if (typeof message.error === 'string' && message.error.length > 0) {
          process.stderr.write(`dsh-hardssh-mcp-bridge: remote process error: ${message.error}\n`)
        }
        // The server closes the socket right after sending this frame.
      } else if (message.type === 'error') {
        remoteReportedError = true
        process.stderr.write(`dsh-hardssh-mcp-bridge: ${typeof message.message === 'string' ? message.message : 'bridge error'}\n`)
        exitCode = 1
      }
    })

    ws.on('unexpected-response', (_request, response) => {
      const status = response.statusCode
      try { response.resume() } catch { /* ignore */ }
      const hint = status === 401
        ? 'authentication failed: the bridge token was rejected (is the DSH host running the current descriptor?)'
        : `bridge endpoint rejected the connection with HTTP ${status}`
      process.stderr.write(`dsh-hardssh-mcp-bridge: ${hint}\n`)
      finish(1)
    })

    ws.on('error', (error) => {
      if (!settled) {
        process.stderr.write(`dsh-hardssh-mcp-bridge: ${error instanceof Error ? error.message : String(error)}\n`)
        finish(1)
      }
    })

    ws.on('close', () => {
      if (settled) return
      if (exitCode !== 0) {
        finish(exitCode)
      } else if (remoteExited || remoteReportedError) {
        finish(remoteReportedError ? 1 : exitCode)
      } else if (stdinEnded) {
        finish(0)
      } else {
        // The bridge connection ended without the remote process reporting an
        // exit (host shut down, network failure, rejected request, ...).
        finish(1)
      }
    })
  })
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`dsh-hardssh-mcp-bridge: ${error.message}\n\n${USAGE}\n`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  let descriptor
  try {
    descriptor = readDescriptor(options.descriptorPath)
  } catch (error) {
    process.stderr.write(`dsh-hardssh-mcp-bridge: ${error.message}\n`)
    process.exitCode = 1
    return
  }
  process.exitCode = await runBridge(options, descriptor)
}

// Only run when executed as a CLI, not when imported by tests.
const invokedDirectly = process.argv[1] !== undefined
  && (process.argv[1].endsWith('mcp-bridge.mjs') || process.argv[1].endsWith('mcp-bridge'))
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`dsh-hardssh-mcp-bridge: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
