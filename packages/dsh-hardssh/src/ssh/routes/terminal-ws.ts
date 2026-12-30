/** WebSocket PTY terminal upgrade route and its per-instance lifecycle. */

import { WebSocket, WebSocketServer } from 'ws'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import type { ShellSession } from '../engine.ts'
import { SSH_API, type TerminalClientFrame, type TerminalServerFrame } from '../protocol.ts'
import { isLoopbackRequest, queryParam } from '../../host-http.ts'
import type { SshRouteContext } from './common.ts'

/** Pause the shell when the socket's send buffer exceeds this… */
const BACKPRESSURE_HIGH_WATER = 1024 * 1024
/** …and resume once it drains below this. */
const BACKPRESSURE_LOW_WATER = 512 * 1024

/**
 * One live terminal upgrade. The session is captured only once openShell
 * resolves; `pending` lets teardown close a shell that is still opening.
 */
interface TerminalEntry {
  ws: WebSocket
  session: ShellSession | undefined
  pending: Promise<ShellSession>
}

/** Strict runtime decoder for client terminal frames. */
function terminalClientFrame(value: unknown): TerminalClientFrame | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const frame = value as Record<string, unknown>
  if (frame.type === 'input') {
    if (typeof frame.data !== 'string') return undefined
    if (Object.keys(frame).some(key => key !== 'type' && key !== 'data')) return undefined
    return { type: 'input', data: frame.data }
  }
  if (frame.type === 'resize') {
    if (!Number.isSafeInteger(frame.cols) || !Number.isSafeInteger(frame.rows)) return undefined
    const cols = frame.cols as number
    const rows = frame.rows as number
    if (cols < 2 || cols > 1_000 || rows < 1 || rows > 1_000) return undefined
    if (Object.keys(frame).some(key => key !== 'type' && key !== 'cols' && key !== 'rows')) return undefined
    return { type: 'resize', cols, rows }
  }
  return undefined
}

export interface TerminalRouteController {
  upgrade: WebUpgradeRoute
  dispose: () => Promise<void>
}

export function terminalRoutes(ctx: Pick<SshRouteContext, 'engine' | 'redact' | 'safeMessage'>): TerminalRouteController {
  const { engine, redact, safeMessage } = ctx
  // Instance-owned websocket server, not module-level: HMR/re-apply must not
  // leave old terminal sockets and SSH shells alive with no owner.
  const terminalWss = new WebSocketServer({ noServer: true })
  const terminals = new Set<TerminalEntry>()
  let disposed = false
  let disposePromise: Promise<void> | undefined

  const dispose = (): Promise<void> => {
    disposePromise ??= (async (): Promise<void> => {
      disposed = true
      const live = [...terminals]
      // Never block on a pending openShell(): one stuck handshake must not
      // delay teardown of the other terminals.
      for (const entry of live) {
        const session = entry.session
        entry.session = undefined
        if (session !== undefined) {
          try { session.close() } catch { /* already closed */ }
        }
        void entry.pending.then((opened) => {
          try { opened.close() } catch { /* already closed */ }
        }, () => undefined)
        const ws = entry.ws
        try {
          if (ws.readyState === WebSocket.OPEN) ws.close(1001, 'terminal server disposed')
          else if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
        } catch {
          // Socket already gone.
        }
      }
      await new Promise<void>((resolve) => {
        terminalWss.close(() => resolve())
      })
    })()
    return disposePromise
  }

  const upgrade: WebUpgradeRoute = {
    path: SSH_API.terminal,
    handler: (req, socket, head) => {
      if (disposed) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      if (!isLoopbackRequest(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const alias = queryParam(url, 'alias')
      if (alias === undefined) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const cols = Number.parseInt(queryParam(url, 'cols') ?? '80', 10)
      const rows = Number.parseInt(queryParam(url, 'rows') ?? '24', 10)
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        const pending = Promise.resolve().then(() => engine.openShell(alias, {
          cols: Number.isFinite(cols) ? cols : 80,
          rows: Number.isFinite(rows) ? rows : 24,
        }))
        const entry: TerminalEntry = { ws, session: undefined, pending }
        terminals.add(entry)
        let session: ShellSession | undefined
        let closed = false
        let paused = false
        const closeSession = (): void => {
          const opened = session
          session = undefined
          entry.session = undefined
          if (opened !== undefined) {
            try { opened.close() } catch { /* already closed */ }
          }
        }
        const closeSocket = (code: number, reason: string): void => {
          if (closed) return
          closed = true
          closeSession()
          try {
            if (ws.readyState === WebSocket.OPEN) ws.close(code, reason)
            else if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
          } catch {
            try { ws.terminate() } catch { /* socket already gone */ }
          }
        }
        const resume = (): void => {
          try {
            if (paused && ws.bufferedAmount < BACKPRESSURE_LOW_WATER) {
              paused = false
              session?.resume()
            }
          } catch {
            closeSocket(1011, 'terminal transport failure')
          }
        }
        const sendFrame = (frame: TerminalServerFrame): void => {
          if (closed || ws.readyState !== WebSocket.OPEN) return
          try {
            ws.send(JSON.stringify(frame), resume)
            if (!paused && ws.bufferedAmount > BACKPRESSURE_HIGH_WATER) {
              paused = true
              session?.pause()
            }
          } catch {
            closeSocket(1011, 'terminal transport failure')
          }
        }
        pending.then((opened) => {
          if (closed || ws.readyState !== WebSocket.OPEN) {
            opened.close()
            return
          }
          session = opened
          entry.session = opened
          sendFrame({ type: 'ready', alias })
          // Single redaction choke point for PTY output and exit details.
          opened.onData = (data) => sendFrame({ type: 'output', data: redact(data.toString('utf8')) })
          opened.onExit = (code, error) => {
            sendFrame({ type: 'exit', code, error: error === undefined ? undefined : redact(error) })
            closeSocket(1000, 'terminal exited')
          }
        }).catch((error) => {
          sendFrame({ type: 'exit', code: null, error: safeMessage(error) })
          closeSocket(1011, 'terminal setup failed')
        })
        ws.on('message', (data, isBinary) => {
          // The entire callback is a no-throw boundary.
          try {
            if (isBinary) {
              closeSocket(1003, 'binary terminal frames are unsupported')
              return
            }
            const frame = terminalClientFrame(JSON.parse(String(data)) as unknown)
            if (frame === undefined) {
              closeSocket(1008, 'invalid terminal protocol frame')
              return
            }
            if (session === undefined) {
              closeSocket(1008, 'terminal is not ready')
              return
            }
            if (frame.type === 'input') session.send(frame.data)
            else session.resize(frame.cols, frame.rows)
          } catch {
            closeSocket(1008, 'invalid terminal protocol frame')
          }
        })
        ws.on('close', () => {
          closed = true
          closeSession()
          terminals.delete(entry)
        })
        ws.on('error', () => {
          closeSocket(1011, 'terminal socket error')
          terminals.delete(entry)
        })
      })
    },
  }
  return { upgrade, dispose }
}
