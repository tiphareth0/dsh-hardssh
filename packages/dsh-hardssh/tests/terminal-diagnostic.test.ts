/** C9: terminal diagnostics are opt-in (zero I/O by default) and size-capped. */
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  logTerminalDiagnostic,
  TERMINAL_DIAGNOSTIC_MAX_BYTES,
  terminalDiagnosticsEnabled,
} from '../src/terminal-diagnostic.ts'

const saved = process.env.DSH_HARDSSH_DEBUG_TERMINAL
afterEach(() => {
  if (saved === undefined) delete process.env.DSH_HARDSSH_DEBUG_TERMINAL
  else process.env.DSH_HARDSSH_DEBUG_TERMINAL = saved
})

describe('terminal diagnostics', () => {
  it('is disabled by default and performs no disk I/O', () => {
    delete process.env.DSH_HARDSSH_DEBUG_TERMINAL
    const dir = mkdtempSync(join(tmpdir(), 'terminal-diag-'))
    try {
      const path = join(dir, 'diagnostic.log')
      expect(terminalDiagnosticsEnabled()).toBe(false)
      logTerminalDiagnostic('scope', { argv: ['pwsh'] }, path)
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('logs when DSH_HARDSSH_DEBUG_TERMINAL=1 and keeps the file within 2 MiB', () => {
    process.env.DSH_HARDSSH_DEBUG_TERMINAL = '1'
    const dir = mkdtempSync(join(tmpdir(), 'terminal-diag-'))
    try {
      const path = join(dir, 'diagnostic.log')
      logTerminalDiagnostic('scope', { argv: ['pwsh'] }, path)
      expect(existsSync(path)).toBe(true)
      expect(statSync(path).size).toBeLessThanOrEqual(TERMINAL_DIAGNOSTIC_MAX_BYTES)
      // An oversized record is truncated to the cap ...
      logTerminalDiagnostic('scope', { blob: 'x'.repeat(TERMINAL_DIAGNOSTIC_MAX_BYTES + 10) }, path)
      expect(statSync(path).size).toBe(TERMINAL_DIAGNOSTIC_MAX_BYTES)
      // ... and the next ordinary record starts a fresh bounded file.
      logTerminalDiagnostic('scope', { ok: true }, path)
      expect(statSync(path).size).toBeLessThan(TERMINAL_DIAGNOSTIC_MAX_BYTES)
      expect(existsSync(path)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
