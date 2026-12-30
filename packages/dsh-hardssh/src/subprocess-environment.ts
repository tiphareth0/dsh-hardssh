/**
 * `SubprocessRuntime.terminalEnvironment()` — the shell-selection probe DSH 0.2.0
 * added to the subprocess seam's abstract surface.
 *
 * `dsh-api-terminal-controller` calls it to pick the sidebar terminal's default
 * shell and then verifies that shell with `resolveExecutable()` on the SAME
 * provider, so the answer must describe the world that provider actually runs
 * commands in. Our facades therefore never guess: they delegate to the runtime
 * that owns the world, or — for the local world on a dsh line that predates the
 * method — derive the same facts the official local provider derives.
 *
 * The type lives here rather than being imported from `@deepseek-ai/dsh-subprocess`
 * because this plugin still builds against the 0.1.x line, where the method (and
 * the type) do not exist yet. Runtime behaviour is version-tolerant: a mounted
 * local runtime that implements the probe wins, one that does not gets the
 * synthesized answer.
 *
 * Missing the method is not a polite degradation: the terminal controller awaits
 * it unconditionally, so an implementer without it surfaced as
 * `终端错误：subprocess.terminalEnvironment is not a function` in the sidebar
 * terminal on dsh 0.2.0 (found by real-machine testing).
 * @module dsh-hardssh/subprocess-environment
 */

import { statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'

/** Operating-system family plus the provider's preferred shell (DSH 0.2.0 shape). */
export interface SubprocessTerminalEnvironment {
  platform: 'posix' | 'windows'
  defaultShell?: string
}

/** The provider-shaped slice of a runtime that may already answer the probe. */
export interface TerminalEnvironmentProbe {
  terminalEnvironment?(signal?: AbortSignal): Promise<SubprocessTerminalEnvironment>
}

/** The login shell of THIS machine, mirroring `dsh-subprocess-local`. */
function hostShell(platform: SubprocessTerminalEnvironment['platform']): string | undefined {
  if (platform === 'windows') {
    // An empty ComSpec counts as absent: the controller would otherwise profile
    // an empty path instead of falling back to cmd.exe.
    const comSpec = process.env.ComSpec
    return comSpec !== undefined && comSpec !== '' ? comSpec : undefined
  }
  if (process.env.SHELL !== undefined && process.env.SHELL !== '') return process.env.SHELL
  try {
    return userInfo().shell ?? undefined
  } catch {
    // A stripped account without a shell entry is not an error: the caller falls
    // back to /bin/sh on its own.
    return undefined
  }
}

/**
 * The environment facts of the LOCAL host.
 *
 * Same derivation as the official local provider (`process.platform`, then
 * `ComSpec` on Windows / `$SHELL` or the passwd entry elsewhere), used when the
 * mounted local runtime cannot answer the probe itself.
 * @param signal - cancellation.
 * @returns platform and preferred shell.
 */
export function localTerminalEnvironment(signal?: AbortSignal): SubprocessTerminalEnvironment {
  signal?.throwIfAborted()
  const platform: SubprocessTerminalEnvironment['platform'] = process.platform === 'win32' ? 'windows' : 'posix'
  const defaultShell = hostShell(platform)
  return defaultShell === undefined ? { platform } : { platform, defaultShell }
}

/**
 * Replace a Windows shell that Node cannot spawn with a real executable.
 *
 * The shell picker resolves an App Execution Alias (`…\Microsoft\WindowsApps\
 * pwsh.exe` → `…\WindowsApps\Microsoft.PowerShell_<ver>_x64__…\pwsh.exe`) that
 * `dsh-subprocess-local` then rejects with
 * `command "…\pwsh.exe" is not an executable file`, because the Store package
 * path is a reparse point, not a regular file. The user sees a dead terminal.
 * Answering with an executable that actually exists keeps the terminal usable;
 * `undefined` lets the caller apply its own fallback.
 * @param shell - the provider's preferred shell (may be undefined).
 * @returns a spawnable shell path, or undefined when none can be found.
 */
function firstExisting(candidates: ReadonlyArray<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === '') continue
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // Missing candidate: keep looking.
    }
  }
  return undefined
}

/**
 * The first spawnable Windows shell (PowerShell family preferred), or undefined.
 * @param preferCommandPrompt - pick cmd.exe first (for a cmd-style shell name).
 * @returns an existing executable path, or undefined off Windows / when none exists.
 */
export function windowsShellFallback(preferCommandPrompt = false): string | undefined {
  if (process.platform !== 'win32') return undefined
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const powerShellFamily = [
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ]
  const commandPrompt = [process.env.ComSpec, join(systemRoot, 'System32', 'cmd.exe')]
  return preferCommandPrompt
    ? firstExisting([...commandPrompt, ...powerShellFamily])
    : firstExisting([...powerShellFamily, ...commandPrompt])
}

/** Executable basenames that make a terminal, not an ordinary command. */
const SHELL_BASENAMES = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe'])

/**
 * A spawnable replacement for a SHELL command name or a Store alias.
 *
 * The terminal controller resolves the chosen shell with `resolveExecutable()`
 * BEFORE it spawns: on this platform a bare `pwsh` resolves to the Windows Store
 * App Execution Alias, and `dsh-subprocess-local` throws
 * `command "…\\pwsh.exe" is not an executable file` right there, so a spawn-time
 * rewrite never runs. Answering the resolver (and the spawn argv) with a real
 * executable is what actually fixes the terminal.
 * @param command - an absolute path or a bare executable name.
 * @returns a spawnable shell, or undefined when `command` is not a shell.
 */
export function spawnableShellFor(command: string | undefined): string | undefined {
  if (command === undefined || command === '') return undefined
  if (process.platform !== 'win32') return undefined
    const base = command.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? ''
    if (!SHELL_BASENAMES.has(base)) return undefined
    // A real shell path that already exists is spawnable as-is: preserve its
    // exact spelling (e.g. the configured cmd.exe path) instead of resolving to
    // a freshly cased fallback.
    if (!/windowsapps/i.test(command)) {
      try {
        if (statSync(command).isFile()) return command
      } catch {
        // bare name / Store alias: fall through to the executable fallback
      }
    }
    // Both a Store App Execution Alias and a bare shell name resolve to a real
    // spawnable executable; cmd-style names prefer cmd.exe.
    return windowsShellFallback(base.startsWith('cmd'))
}

export function sanitizeWindowsShell(shell: string | undefined): string | undefined {
  if (shell === undefined || shell === '') return undefined
  if (process.platform !== 'win32') return shell
  if (!/windowsapps/i.test(shell)) return shell
  return windowsShellFallback()
}
/**
 * Sanitize the argv the terminal controller is about to spawn.
 *
 * `resolveShell()` may skip `terminalEnvironment()` entirely when a shell is
 * configured or remembered (`request.shellPath`/`config.shell`): it calls
 * `resolveExecutable()` instead, which can still hand back the Windows Store
 * `pwsh.exe` alias. `dsh-subprocess-local` then refuses to spawn it
 * ("is not an executable file"). Rewriting argv[0] at the spawn boundary is the
 * only place every path shares.
 * @param argv - the argv about to be spawned.
 * @returns the same argv when nothing needs replacing, else a spawnable one.
 */
export function sanitizeTerminalArgv(argv: readonly string[]): readonly string[] {
  const first = argv[0]
  if (first === undefined) return argv
    // Try the shell-specific resolver FIRST: sanitizeWindowsShell() returns a
    // bare `pwsh`/`powershell` unchanged, which would short-circuit `??` and
    // never let spawnableShellFor() resolve it to a real executable.
    const replacement = spawnableShellFor(first) ?? sanitizeWindowsShell(first)
  if (replacement === undefined || replacement === first) return argv
  // cmd.exe takes no `-NoLogo`-style flags; drop the PowerShell args in that case.
  const base = replacement.slice(replacement.lastIndexOf('\\') + 1).toLowerCase()
  return base === 'cmd.exe' ? [replacement] : [replacement, ...argv.slice(1)]
}
/**
 * Ask a runtime that implements the 0.2.0 probe, else answer for the local host.
 *
 * Delegation is preferred wherever the runtime owns a real answer (the official
 * local provider inspects its own environment); the synthesized fallback exists
 * only for dsh lines that predate the method.
 * @param runtime - the runtime whose world will run the terminal.
 * @param signal - cancellation.
 * @returns platform and preferred shell.
 */
export async function delegateOrLocalTerminalEnvironment(
  runtime: TerminalEnvironmentProbe | undefined,
  signal?: AbortSignal,
): Promise<SubprocessTerminalEnvironment> {
  const environment = typeof runtime?.terminalEnvironment === 'function'
    ? await runtime.terminalEnvironment(signal)
    : localTerminalEnvironment(signal)
  return environment.defaultShell === undefined
    ? environment
    : { ...environment, defaultShell: sanitizeWindowsShell(environment.defaultShell) }
}
