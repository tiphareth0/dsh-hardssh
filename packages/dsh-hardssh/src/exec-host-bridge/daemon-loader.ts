/**
 * Dynamic loader for the official `@deepseek-ai/dsh-exec-host/daemon.js` bundle.
 *
 * Resolves lazily with zero static dependency on `@deepseek-ai/dsh-exec-host`,
 * hashes with SHA-256, and validates the first-line metadata banner. Failures
 * always return `{ available: false, reason }` so Plane 2 stays unaffected.
 *
 * @module dsh-hardssh/exec-host-bridge/daemon-loader
 */

import { createHash } from 'node:crypto'
import { readFile as readFileFromDisk } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const EXEC_HOST_PACKAGE = '@deepseek-ai/dsh-exec-host'
export const EXEC_HOST_DAEMON_SPECIFIER = `${EXEC_HOST_PACKAGE}/daemon.js`
export const DAEMON_BANNER_PREFIX = '// dsh-exec-host-daemon '
export const MAX_DAEMON_BANNER_BYTES = 4096
export const DAEMON_PATH_ENV = 'DSH_EXEC_HOST_DAEMON_PATH'

export interface DaemonBannerMetadata {
  version?: string
  protocol?: { major?: number; minor?: number } | Record<string, unknown>
  capabilities?: string[]
  node?: string
  [key: string]: unknown
}

export interface DaemonBanner {
  raw: string
  metadata: DaemonBannerMetadata
  node: string
  version?: string
  protocol?: DaemonBannerMetadata['protocol']
  capabilities?: string[]
}

export interface LoadedExecHostDaemon {
  available: true
  path: string
  daemonPath: string
  source: string
  digest: string
  sha256: string
  digest12: string
  banner: DaemonBanner
  metadata: DaemonBannerMetadata
  node: string
  version?: string
  protocol?: DaemonBanner['protocol']
  capabilities?: string[]
}

export interface UnavailableExecHostDaemon {
  available: false
  reason: string
}

export type DaemonLoadResult = LoadedExecHostDaemon | UnavailableExecHostDaemon

export interface LoadExecHostDaemonOptions {
  specifier?: string
  daemonPath?: string | URL
  resolve?: (specifier: string) => string | URL | Promise<string | URL>
  readFile?: (path: string) => Promise<Uint8Array | string> | Uint8Array | string
  env?: Record<string, string | undefined>
}

export class DaemonBannerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DaemonBannerError'
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function sha256Hex(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function parseDaemonBanner(source: string): DaemonBanner {
  if (typeof source !== 'string' || source.length === 0) {
    throw new DaemonBannerError('daemon source is empty')
  }
  const nl = source.indexOf('\n')
  const raw = (nl === -1 ? source : source.slice(0, nl)).replace(/\r$/, '')
  if (!raw.startsWith(DAEMON_BANNER_PREFIX)) {
    throw new DaemonBannerError(`daemon banner must start with ${JSON.stringify(DAEMON_BANNER_PREFIX)}`)
  }
  const bytes = Buffer.byteLength(raw, 'utf8')
  if (bytes > MAX_DAEMON_BANNER_BYTES) {
    throw new DaemonBannerError(`daemon banner is ${bytes} bytes (limit ${MAX_DAEMON_BANNER_BYTES})`)
  }
  const payload = raw.slice(DAEMON_BANNER_PREFIX.length).trim()
  if (payload === '') throw new DaemonBannerError('daemon banner has no JSON metadata')
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    throw new DaemonBannerError(`daemon banner is not valid JSON: ${errorMessage(error)}`)
  }
  if (!isRecord(parsed)) throw new DaemonBannerError('daemon banner metadata must be a JSON object')
  const metadata = parsed as DaemonBannerMetadata
  if (typeof metadata.node !== 'string' || metadata.node.trim() === '') {
    throw new DaemonBannerError('daemon banner does not declare a required "node" semver range')
  }
  return {
    raw,
    metadata,
    node: metadata.node.trim(),
    ...(typeof metadata.version === 'string' ? { version: metadata.version } : {}),
    ...(metadata.protocol !== undefined ? { protocol: metadata.protocol } : {}),
    ...(Array.isArray(metadata.capabilities)
      ? { capabilities: metadata.capabilities.filter((x): x is string => typeof x === 'string') }
      : {}),
  }
}

export function tryParseDaemonBanner(source: string): DaemonBanner | undefined {
  try { return parseDaemonBanner(source) } catch { return undefined }
}

// ---------------------------------------------------------------- Node semver

interface SemVer {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

interface Comparator {
  op: '>=' | '>' | '<=' | '<' | '='
  version: SemVer
}

function parseSemVer(input: string): SemVer | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(input.trim())
  if (m === null) return undefined
  return { major: +m[1]!, minor: +m[2]!, patch: +m[3]!, prerelease: m[4] ? m[4].split('.') : [] }
}

function parsePartial(input: string): { major?: number; minor?: number; patch?: number; prerelease: string[] } | undefined {
  const m = /^v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(input.trim())
  if (m === null) return undefined
  const num = (s?: string) => (s === undefined || /^[xX*]$/.test(s) ? undefined : Number(s))
  const major = num(m[1])
  const minor = major === undefined ? undefined : num(m[2])
  const patch = minor === undefined ? undefined : num(m[3])
  return { major, minor, patch, prerelease: m[4] ? m[4].split('.') : [] }
}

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
  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const l = a.prerelease[i]
    const r = b.prerelease[i]
    if (l === undefined) return -1
    if (r === undefined) return 1
    const ln = /^\d+$/.test(l)
    const rn = /^\d+$/.test(r)
    if (ln && rn) { if (Number(l) !== Number(r)) return Number(l) - Number(r) }
    else if (ln !== rn) return ln ? -1 : 1
    else if (l !== r) return l < r ? -1 : 1
  }
  return 0
}

export function parseNodeVersion(output: string): string | undefined {
  if (typeof output !== 'string') return undefined
  const m = /(?:^|[^\w.])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(output.trim())
  if (m === null) return undefined
  const base = `v${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`
  return m[4] === undefined ? base : `${base}-${m[4]}`
}

function expandToken(token: string): Comparator[] | undefined {
  if (token === '' || /^[xX*]$/.test(token)) return []
  const m = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(token)
  if (m === null) return undefined
  const op = m[1] ?? ''
  const p = parsePartial(m[2] ?? '')
  if (p === undefined) return undefined
  if (p.major === undefined) return []
  const lo: SemVer = { major: p.major, minor: p.minor ?? 0, patch: p.patch ?? 0, prerelease: p.prerelease }
  if (op === '^') {
    const hi: SemVer = lo.major > 0
      ? { major: lo.major + 1, minor: 0, patch: 0, prerelease: [] }
      : p.minor !== undefined && lo.minor > 0
        ? { major: 0, minor: lo.minor + 1, patch: 0, prerelease: [] }
        : p.minor !== undefined && p.patch !== undefined
          ? { major: 0, minor: 0, patch: lo.patch + 1, prerelease: [] }
          : p.minor !== undefined
            ? { major: 0, minor: lo.minor + 1, patch: 0, prerelease: [] }
            : { major: 1, minor: 0, patch: 0, prerelease: [] }
    return [{ op: '>=', version: lo }, { op: '<', version: hi }]
  }
  if (op === '~') {
    const hi: SemVer = p.minor === undefined
      ? { major: lo.major + 1, minor: 0, patch: 0, prerelease: [] }
      : { major: lo.major, minor: lo.minor + 1, patch: 0, prerelease: [] }
    return [{ op: '>=', version: lo }, { op: '<', version: hi }]
  }
  if (op === '>=' || op === '>' || op === '<=' || op === '<') return [{ op, version: lo }]
  if (p.minor === undefined) return [{ op: '>=', version: lo }, { op: '<', version: { major: lo.major + 1, minor: 0, patch: 0, prerelease: [] } }]
  if (p.patch === undefined) return [{ op: '>=', version: lo }, { op: '<', version: { major: lo.major, minor: lo.minor + 1, patch: 0, prerelease: [] } }]
  return [{ op: '=', version: lo }]
}

function checkComparators(candidate: SemVer, list: Comparator[]): boolean {
  for (const { op, version } of list) {
    const cmp = compareSemVer(candidate, version)
    if (op === '>=' && cmp < 0) return false
    if (op === '>' && cmp <= 0) return false
    if (op === '<=' && cmp > 0) return false
    if (op === '<' && cmp >= 0) return false
    if (op === '=' && cmp !== 0) return false
  }
  if (candidate.prerelease.length > 0) {
    const allowed = list.some(({ version }) =>
      version.prerelease.length > 0
      && version.major === candidate.major
      && version.minor === candidate.minor
      && version.patch === candidate.patch)
    if (!allowed) return false
  }
  return true
}

function satisfiesBranch(candidate: SemVer, branch: string): boolean {
  const text = branch.trim().replace(/,\s*/g, ' ').trim()
  if (text === '' || /^[xX*]$/.test(text)) return true
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text)
  if (hyphen !== null) {
    const lo = expandToken(`>=${hyphen[1]!}`)
    const hp = parsePartial(hyphen[2]!)
    if (lo === undefined || hp === undefined || hp.major === undefined) return false
    const hi: SemVer = hp.minor === undefined
      ? { major: hp.major + 1, minor: 0, patch: 0, prerelease: [] }
      : hp.patch === undefined
        ? { major: hp.major, minor: hp.minor + 1, patch: 0, prerelease: [] }
        : { major: hp.major, minor: hp.minor, patch: hp.patch + 1, prerelease: [] }
    return checkComparators(candidate, [...lo, { op: '<', version: hi }])
  }
  const list: Comparator[] = []
  for (const token of text.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/)) {
    const expanded = expandToken(token)
    if (expanded === undefined) return false
    list.push(...expanded)
  }
  return checkComparators(candidate, list)
}

export function satisfiesNodeRange(version: string, range: string): boolean {
  const cleaned = typeof version === 'string' ? version.trim().replace(/^node\s+/i, '') : ''
  const candidate = parseSemVer(cleaned) ?? parseSemVer(parseNodeVersion(cleaned) ?? '')
  if (candidate === undefined) return false
  if (typeof range !== 'string' || range.trim() === '') return true
  return range.split('||').some(branch => satisfiesBranch(candidate, branch))
}

// ------------------------------------------------------------------- loading

function toLocalPath(value: string | URL): string {
  if (value instanceof URL) {
    if (value.protocol !== 'file:') throw new Error(`unsupported daemon URL protocol: ${value.protocol}`)
    return fileURLToPath(value)
  }
  if (value.startsWith('file:')) return fileURLToPath(value)
  return isAbsolute(value) ? value : resolve(value)
}

async function resolveWithNode(specifier: string): Promise<string> {
  const meta = import.meta as ImportMeta & { resolve?: (target: string) => string }
  if (typeof meta.resolve === 'function') {
    try { return meta.resolve(specifier) } catch { /* fall through */ }
  }
  const req = createRequire(import.meta.url)
  try { return req.resolve(specifier) } catch { /* fall through */ }
  const pkgJson = req.resolve(`${EXEC_HOST_PACKAGE}/package.json`)
  return resolve(dirname(pkgJson), 'lib', 'daemon.js')
}

export async function loadExecHostDaemon(options: LoadExecHostDaemonOptions = {}): Promise<DaemonLoadResult> {
  try {
    const env = options.env ?? process.env
    const specifier = options.specifier ?? EXEC_HOST_DAEMON_SPECIFIER
    const override = env[DAEMON_PATH_ENV]?.trim()
    const located = options.daemonPath
      ?? (override ? override : undefined)
      ?? (options.resolve ? await options.resolve(specifier) : await resolveWithNode(specifier))
    if (!located) return { available: false, reason: `daemon location for ${specifier} is empty` }
    const path = toLocalPath(located)
    const raw = await (options.readFile ?? (p => readFileFromDisk(p)))(path)
    const bytes = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw)
    if (bytes.length === 0) return { available: false, reason: `daemon bundle at ${path} is empty` }
    const digest = sha256Hex(bytes)
    const source = bytes.toString('utf8')
    const banner = parseDaemonBanner(source)
    return {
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
      ...(banner.version !== undefined ? { version: banner.version } : {}),
      ...(banner.protocol !== undefined ? { protocol: banner.protocol } : {}),
      ...(banner.capabilities !== undefined ? { capabilities: banner.capabilities } : {}),
    }
  } catch (error) {
    return { available: false, reason: errorMessage(error) }
  }
}
