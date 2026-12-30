/**
 * Dynamic loader for the official DSH execution-host daemon bundle.
 *
 * The bridge deliberately has NO static dependency on `@deepseek-ai/dsh-exec-host`:
 * the package is experimental and may be absent (or changed) in a given host
 * installation. Everything here is resolved lazily through `import.meta.resolve`
 * (with a `createRequire` fallback for bundled/older runtimes), read as bytes,
 * hashed with SHA-256, and validated through the first-line metadata banner.
 *
 * Any failure is reported as `{ available: false, reason }`; this module never
 * throws from `loadExecHostDaemon`, so the main (Plane 2) runtime keeps working.
 *
 * @module dsh-hardssh/exec-host-bridge/daemon-loader
 */

import { createHash } from 'node:crypto'
import { readFile as readFileFromDisk } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Package that ships the official execution-host daemon bundle. */
export const EXEC_HOST_PACKAGE = '@deepseek-ai/dsh-exec-host'
/** Exported daemon subpath inside that package. */
export const EXEC_HOST_DAEMON_EXPORT = './daemon.js'
/** Bare module specifier resolved at runtime (kept dynamic on purpose). */
export const EXEC_HOST_DAEMON_SPECIFIER = `${EXEC_HOST_PACKAGE}/daemon.js`
/** First-line metadata banner prefix written by the daemon build. */
export const DAEMON_BANNER_PREFIX = '// dsh-exec-host-daemon '
/** Upper bound for the banner line, in bytes, required by the protocol. */
export const MAX_DAEMON_BANNER_BYTES = 4096
/** Environment override for packaged deployments with a private daemon copy. */
export const DAEMON_PATH_ENV = 'DSH_EXEC_HOST_DAEMON_PATH'

/** Machine-readable metadata from the daemon banner. */
export interface DaemonBannerMetadata {
  version?: string
  protocol?: { major?: number; minor?: number } | Record<string, unknown>
  capabilities?: string[]
  node?: string
  [key: string]: unknown
}

/** Parsed first-line banner of the daemon bundle. */
export interface DaemonBanner {
  /** Raw first line (without the trailing newline). */
  raw: string
  /** Parsed JSON metadata object. */
  metadata: DaemonBannerMetadata
  /** Required Node.js range, e.g. `^24.22.3 || >=26.13.1`. */
  node: string
  version?: string
  protocol?: DaemonBannerMetadata['protocol']
  capabilities?: string[]
}

/** A daemon bundle successfully located, read, hashed and validated. */
export interface LoadedExecHostDaemon {
  available: true
  /** Absolute local path of the daemon bundle. */
  path: string
  /** Alias of `path`, kept for callers that use the official naming. */
  daemonPath: string
  /** UTF-8 source text of the bundle. */
  source: string
  /** Full SHA-256 hex digest of the bundle bytes. */
  digest: string
  /** Alias of `digest`. */
  sha256: string
  /** First 12 hex characters of the digest (the remote cache key). */
  digest12: string
  banner: DaemonBanner
  metadata: DaemonBannerMetadata
  /** Required Node.js semver range from the banner. */
  node: string
  version?: string
  protocol?: DaemonBanner['protocol']
  capabilities?: string[]
}

/** The daemon could not be loaded; the bridge must stay on Plane 2. */
export interface UnavailableExecHostDaemon {
  available: false
  reason: string
}

export type DaemonLoadResult = LoadedExecHostDaemon | UnavailableExecHostDaemon

/** Injectable resolver/reader used by tests and packaged deployments. */
export interface LoadExecHostDaemonOptions {
  /** Resolution target; defaults to `@deepseek-ai/dsh-exec-host/daemon.js`. */
  specifier?: string
  /** Direct local path or file URL; bypasses resolution entirely. */
  daemonPath?: string | URL
  /** Custom resolver (may return a path or file URL, sync or async). */
  resolve?: (specifier: string) => string | URL | Promise<string | URL>
  /** Custom reader (path -> bytes or string). */
  readFile?: (path: string) => Promise<Uint8Array | string> | Uint8Array | string
  /** Environment used for the `DSH_EXEC_HOST_DAEMON_PATH` override. */
  env?: Record<string, string | undefined>
}

/** Thrown by `parseDaemonBanner`; `loadExecHostDaemon` converts it to a reason. */
export class DaemonBannerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DaemonBannerError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** SHA-256 hex digest for bytes or text. */
export function sha256Hex(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Parse and validate the daemon's first-line metadata banner.
 *
 * @param source - daemon bundle source text.
 * @returns the validated banner.
 * @throws {DaemonBannerError} when the first line is missing, malformed, too
 *   long, not JSON, or lacks the required `node` semver range.
 */
export function parseDaemonBanner(source: string): DaemonBanner {
  if (typeof source !== 'string' || source.length === 0) {
    throw new DaemonBannerError('daemon source is empty')
  }
  const newline = source.indexOf('\n')
  const raw = (newline === -1 ? source : source.slice(0, newline)).replace(/\r$/, '')
  if (!raw.startsWith(DAEMON_BANNER_PREFIX)) {
    throw new DaemonBannerError(`daemon banner must start with ${JSON.stringify(DAEMON_BANNER_PREFIX)}`)
  }
  const bannerBytes = Buffer.byteLength(raw, 'utf8')
  if (bannerBytes > MAX_DAEMON_BANNER_BYTES) {
    throw new DaemonBannerError(`daemon banner is ${bannerBytes} bytes (limit ${MAX_DAEMON_BANNER_BYTES})`)
  }
  const payload = raw.slice(DAEMON_BANNER_PREFIX.length).trim()
  if (payload === '') {
    throw new DaemonBannerError('daemon banner has no JSON metadata')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    throw new DaemonBannerError(`daemon banner is not valid JSON: ${errorMessage(error)}`)
  }
  if (!isRecord(parsed)) {
    throw new DaemonBannerError('daemon banner metadata must be a JSON object')
  }
  const metadata = parsed as DaemonBannerMetadata
  if (typeof metadata.node !== 'string' || metadata.node.trim() === '') {
    throw new DaemonBannerError('daemon banner does not declare a required "node" semver range')
  }
  const banner: DaemonBanner = {
    raw,
    metadata,
    node: metadata.node.trim(),
  }
  if (typeof metadata.version === 'string') banner.version = metadata.version
  if (metadata.protocol !== undefined) banner.protocol = metadata.protocol
  if (Array.isArray(metadata.capabilities)) {
    banner.capabilities = metadata.capabilities.filter((item): item is string => typeof item === 'string')
  }
  return banner
}

/** Non-throwing variant of `parseDaemonBanner`. */
export function tryParseDaemonBanner(source: string): DaemonBanner | undefined {
  try {
    return parseDaemonBanner(source)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- Node semver

interface SemVer {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

interface PartialVersion {
  major?: number
  minor?: number
  patch?: number
  prerelease: string[]
}

interface Comparator {
  op: '>=' | '>' | '<=' | '<' | '='
  version: SemVer
}

const NUMERIC = /^\d+$/

function parseSemVer(input: string): SemVer | undefined {
  if (typeof input !== 'string') return undefined
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(input.trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function parsePartialVersion(input: string): PartialVersion | undefined {
  const match = /^v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(input.trim())
  if (match === null) return undefined
  const num = (part: string | undefined): number | undefined => {
    if (part === undefined || part === 'x' || part === 'X' || part === '*') return undefined
    return Number(part)
  }
  const major = num(match[1])
  const minor = major === undefined ? undefined : num(match[2])
  const patch = minor === undefined ? undefined : num(match[3])
  return {
    major,
    minor,
    patch,
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function fullVersion(partial: PartialVersion): SemVer {
  return {
    major: partial.major ?? 0,
    minor: partial.minor ?? 0,
    patch: partial.patch ?? 0,
    prerelease: partial.prerelease,
  }
}

function compareIdentifiers(left: string, right: string): number {
  const leftNumeric = NUMERIC.test(left)
  const rightNumeric = NUMERIC.test(right)
  if (leftNumeric && rightNumeric) return Number(left) - Number(right)
  if (leftNumeric) return -1
  if (rightNumeric) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

/** Compare two semantic versions (prerelease aware). */
export function compareSemVer(left: string | SemVer, right: string | SemVer): number {
  const a = typeof left === 'string' ? parseSemVer(left) : left
  const b = typeof right === 'string' ? parseSemVer(right) : right
  if (a === undefined || b === undefined) return Number.NaN
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const leftId = a.prerelease[index]
    const rightId = b.prerelease[index]
    if (leftId === undefined) return -1
    if (rightId === undefined) return 1
    const order = compareIdentifiers(leftId, rightId)
    if (order !== 0) return order
  }
  return 0
}

/**
 * Parse the version printed by `node -v` (or a version found in other probe
 * output) and return it normalized with a leading `v`.
 */
export function parseNodeVersion(output: string): string | undefined {
  if (typeof output !== 'string') return undefined
  const match = /(?:^|[^\w.])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(output.trim())
  if (match === null) return undefined
  const base = `v${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`
  return match[4] === undefined ? base : `${base}-${match[4]}`
}

function addComparator(list: Comparator[], op: Comparator['op'], version: SemVer): void {
  list.push({ op, version })
}

function upperExclusive(version: SemVer): SemVer {
  return {
    major: version.major + 1,
    minor: 0,
    patch: 0,
    prerelease: [],
  }
}

/** Convert one comparator/range token into zero or more simple comparators. */
function expandToken(token: string): Comparator[] | undefined {
  if (token === '' || token === '*' || token === 'x' || token === 'X') return []
  const operatorMatch = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(token)
  if (operatorMatch === null) return undefined
  const operator = operatorMatch[1] ?? ''
  const partial = parsePartialVersion(operatorMatch[2] ?? '')
  if (partial === undefined) return undefined
  if (partial.major === undefined) {
    // `*`, `x`, `^*`, `~*` all match every version.
    return []
  }
  const lower = fullVersion(partial)
  const comparators: Comparator[] = []
  if (operator === '^') {
    addComparator(comparators, '>=', lower)
    let ceiling: SemVer
    if (lower.major > 0) {
      ceiling = { major: lower.major + 1, minor: 0, patch: 0, prerelease: [] }
    } else if (partial.minor !== undefined && lower.minor > 0) {
      ceiling = { major: 0, minor: lower.minor + 1, patch: 0, prerelease: [] }
    } else if (partial.minor !== undefined && partial.patch !== undefined) {
      ceiling = { major: 0, minor: 0, patch: lower.patch + 1, prerelease: [] }
    } else if (partial.minor !== undefined) {
      ceiling = { major: 0, minor: lower.minor + 1, patch: 0, prerelease: [] }
    } else {
      ceiling = { major: 1, minor: 0, patch: 0, prerelease: [] }
    }
    addComparator(comparators, '<', ceiling)
    return comparators
  }
  if (operator === '~') {
    addComparator(comparators, '>=', lower)
    const ceiling: SemVer = partial.minor === undefined
      ? { major: lower.major + 1, minor: 0, patch: 0, prerelease: [] }
      : { major: lower.major, minor: lower.minor + 1, patch: 0, prerelease: [] }
    addComparator(comparators, '<', ceiling)
    return comparators
  }
  if (operator === '>=' || operator === '>' || operator === '<=' || operator === '<') {
    addComparator(comparators, operator, lower)
    return comparators
  }
  if (operator === '=') {
    if (partial.minor === undefined) {
      addComparator(comparators, '>=', lower)
      addComparator(comparators, '<', upperExclusive(lower))
    } else if (partial.patch === undefined) {
      addComparator(comparators, '>=', lower)
      addComparator(comparators, '<', { major: lower.major, minor: lower.minor + 1, patch: 0, prerelease: [] })
    } else {
      addComparator(comparators, '=', lower)
    }
    return comparators
  }
  // Bare version / partial version.
  if (partial.minor === undefined) {
    addComparator(comparators, '>=', lower)
    addComparator(comparators, '<', upperExclusive(lower))
  } else if (partial.patch === undefined) {
    addComparator(comparators, '>=', lower)
    addComparator(comparators, '<', { major: lower.major, minor: lower.minor + 1, patch: 0, prerelease: [] })
  } else {
    addComparator(comparators, '=', lower)
  }
  return comparators
}

function checkComparator(candidate: SemVer, comparator: Comparator): boolean {
  const order = compareSemVer(candidate, comparator.version)
  switch (comparator.op) {
    case '>=': return order >= 0
    case '>': return order > 0
    case '<=': return order <= 0
    case '<': return order < 0
    case '=': return order === 0
  }
}

function satisfiesBranch(candidate: SemVer, branch: string): boolean {
  const text = branch.trim().replace(/,\s*/g, ' ').trim()
  if (text === '' || text === '*' || text === 'x' || text === 'X') return true
  // Hyphen ranges: `a - b`.
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text)
  if (hyphen !== null) {
    const low = expandToken(`>=${hyphen[1] ?? ''}`)
    const highPartial = parsePartialVersion(hyphen[2] ?? '')
    if (low === undefined || highPartial === undefined || highPartial.major === undefined) return false
    const high = fullVersion(highPartial)
    const comparators = [...low, {
      op: '<' as const,
      version: highPartial.minor === undefined
        ? upperExclusive(high)
        : highPartial.patch === undefined
          ? { major: high.major, minor: high.minor + 1, patch: 0, prerelease: [] }
          : { major: high.major, minor: high.minor, patch: high.patch + 1, prerelease: [] },
    }]
    return satisfiesComparators(candidate, comparators)
  }
  // Normalize spaces after operators (`>= 24.0.0` -> `>=24.0.0`).
  const normalized = text.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
  const comparators: Comparator[] = []
  for (const token of normalized.split(/\s+/)) {
    const expanded = expandToken(token)
    if (expanded === undefined) return false
    comparators.push(...expanded)
  }
  return satisfiesComparators(candidate, comparators)
}

function satisfiesComparators(candidate: SemVer, comparators: Comparator[]): boolean {
  for (const comparator of comparators) {
    if (!checkComparator(candidate, comparator)) return false
  }
  if (candidate.prerelease.length > 0) {
    // Standard semver: a prerelease only matches when a comparator in the same
    // range explicitly opts into a prerelease of the same major.minor.patch.
    const allowed = comparators.some(comparator =>
      comparator.version.prerelease.length > 0
      && comparator.version.major === candidate.major
      && comparator.version.minor === candidate.minor
      && comparator.version.patch === candidate.patch)
    if (!allowed) return false
  }
  return true
}

/**
 * Whether a Node.js version (with or without a leading `v`) satisfies a semver
 * range of the subset used by the daemon banner (`^`, `~`, `>=`, `>`, `<=`,
 * `<`, `=`, bare/partial versions, `||`, hyphen ranges, `*`).
 */
export function satisfiesNodeRange(version: string, range: string): boolean {
  const cleaned = typeof version === 'string' ? version.trim().replace(/^node\s+/i, '') : ''
  const candidate = parseSemVer(cleaned) ?? parseSemVer(parseNodeVersion(cleaned) ?? '')
  if (candidate === undefined) return false
  if (typeof range !== 'string' || range.trim() === '') return true
  return range.split('||').some(branch => satisfiesBranch(candidate, branch))
}

/** Alias for non-Node callers. */
export const satisfiesSemverRange = satisfiesNodeRange

// ------------------------------------------------------------------- loading

function toLocalPath(value: string | URL): string {
  if (value instanceof URL) {
    if (value.protocol !== 'file:') {
      throw new Error(`unsupported daemon URL protocol: ${value.protocol}`)
    }
    return fileURLToPath(value)
  }
  if (value.startsWith('file:')) return fileURLToPath(value)
  return isAbsolute(value) ? value : resolve(value)
}

async function resolveWithNode(specifier: string): Promise<string> {
  const errors: string[] = []
  const meta = import.meta as ImportMeta & { resolve?: (target: string) => string }
  if (typeof meta.resolve === 'function') {
    try {
      return meta.resolve(specifier)
    } catch (error) {
      errors.push(`import.meta.resolve: ${errorMessage(error)}`)
    }
  }
  const require = createRequire(import.meta.url)
  try {
    return require.resolve(specifier)
  } catch (error) {
    errors.push(`require.resolve: ${errorMessage(error)}`)
  }
  // Bundled fallback: locate the package root and derive the built daemon path.
  try {
    const packageJson = require.resolve(`${EXEC_HOST_PACKAGE}/package.json`)
    return resolve(dirname(packageJson), 'lib', 'daemon.js')
  } catch (error) {
    errors.push(`package fallback: ${errorMessage(error)}`)
  }
  throw new Error(`cannot resolve ${specifier} (${errors.join('; ')})`)
}

function coerceBytes(value: Uint8Array | string): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8')
  return Buffer.from(value)
}

/**
 * Locate, read, hash and validate the official daemon bundle.
 *
 * Never throws: every failure becomes `{ available: false, reason }`.
 */
export async function loadExecHostDaemon(options: LoadExecHostDaemonOptions = {}): Promise<DaemonLoadResult> {
  try {
    const env = options.env ?? process.env
    const specifier = options.specifier ?? EXEC_HOST_DAEMON_SPECIFIER
    let located: string | URL | undefined = options.daemonPath
    if (located === undefined) {
      const override = env[DAEMON_PATH_ENV]
      if (typeof override === 'string' && override.trim() !== '') {
        located = override.trim()
      }
    }
    if (located === undefined) {
      if (typeof options.resolve === 'function') {
        located = await options.resolve(specifier)
      } else {
        located = await resolveWithNode(specifier)
      }
    }
    if (located === undefined || located === null) {
      return { available: false, reason: `daemon location for ${specifier} is empty` }
    }
    const path = toLocalPath(located)
    const read = options.readFile ?? (async (target: string) => await readFileFromDisk(target))
    const raw = await read(path)
    const bytes = coerceBytes(raw)
    if (bytes.length === 0) return { available: false, reason: `daemon bundle at ${path} is empty` }
    const digest = sha256Hex(bytes)
    const source = bytes.toString('utf8')
    const banner = parseDaemonBanner(source)
    const loaded: LoadedExecHostDaemon = {
      available: true,
      path,
      daemonPath: path,
      source,
      digest,
      sha256: digest,
      digest12: digest.slice(0, 12),
      banner,
      metadata: banner.metadata,
      node: banner.node,
    }
    if (banner.version !== undefined) loaded.version = banner.version
    if (banner.protocol !== undefined) loaded.protocol = banner.protocol
    if (banner.capabilities !== undefined) loaded.capabilities = banner.capabilities
    return loaded
  } catch (error) {
    return { available: false, reason: errorMessage(error) }
  }
}

/** Short alias for `loadExecHostDaemon`. */
export const loadDaemon = loadExecHostDaemon
