/**
 * Terminal diagnostics: one append-only line per terminal spawn decision.
 *
 * The sidebar terminal is owned by DSH's `terminal-controller`, which resolves
 * a shell through several providers and paths (`terminalEnvironment()`,
 * `resolveExecutable()`, a remembered `shellPath`). When a Windows Store alias
 * reaches `dsh-subprocess-local` the user sees
 * `terminal error: subprocess-local: … is not an executable file`, and it is not
 * observable from the outside which provider produced that argv. Recording the
 * decision at every seam we own (switch facade, local workspace provider) makes
 * the next report answerable without guessing.
 *
 * Diagnostics must never break a terminal: every failure is swallowed.
 * @module dsh-hardssh/terminal-diagnostic
 */

  import { appendFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** `<home>/.dsh/dsh-hardssh-terminal.log` — beside the profile, easy to find. */
  export const TERMINAL_DIAGNOSTIC_PATH = join(homedir(), '.dsh', 'dsh-hardssh-terminal.log')

  /** Hard cap for the single diagnostic file (2 MiB). */
  export const TERMINAL_DIAGNOSTIC_MAX_BYTES = 2 * 1024 * 1024

  /** Whether terminal diagnostics are enabled. Off by default: zero disk I/O. */
  export function terminalDiagnosticsEnabled(): boolean {
    return process.env.DSH_HARDSSH_DEBUG_TERMINAL === '1'
  }

  /**
   * Append one diagnostic record.
   * @param scope - the seam that made the decision (`switch.spawnTerminal`, …).
   * @param data - JSON-serializable facts (argv, cwd, chosen runtime).
   * @param path - override for tests; defaults to the profile-adjacent log path.
   */
  export function logTerminalDiagnostic(scope: string, data: Record<string, unknown>, path = TERMINAL_DIAGNOSTIC_PATH): void {
    if (!terminalDiagnosticsEnabled()) return
    try {
      let line = Buffer.from(`${new Date().toISOString()} ${scope} ${JSON.stringify(data)}\n`, 'utf8')
      if (line.length > TERMINAL_DIAGNOSTIC_MAX_BYTES) line = line.subarray(0, TERMINAL_DIAGNOSTIC_MAX_BYTES)
      let size = 0
      try { size = statSync(path).size } catch { /* first write */ }
      if (size + line.length > TERMINAL_DIAGNOSTIC_MAX_BYTES) {
        // Bound the single file: start a fresh file with the newest record
        // instead of growing without limit.
        writeFileSync(path, line)
        return
      }
      appendFileSync(path, line)
    } catch {
      // A diagnostic must never break the operation it describes.
    }
  }
