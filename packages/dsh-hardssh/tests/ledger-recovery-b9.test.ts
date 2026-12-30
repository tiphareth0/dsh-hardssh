/**
 * B9: ledger recovery after the migration day's marker ids went stale.
 *
 * The cutover marker froze ids A/B. Later the user deleted B and created C, so a
 * healthy `.last-good` / `.backup-*` snapshot is {A, C}. Recovery must trust that
 * snapshot (not reject it for lacking B and resurrect B from the legacy source),
 * must validate the temporary file before publishing it, and must move a corrupt
 * ledger aside instead of tripping over it.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { migrateLegacySshLedger, recoverGenericLedger } from '../src/runtime/workspace-migration.ts'

function record(id: string, anchor: string) {
  return {
    id,
    title: `ws-${id}`,
    alias: 'host',
    remoteRoot: `/srv/${id}`,
    anchorPath: anchor,
    createdAt: '2025-01-01T00:00:00.000Z',
  }
}

/** A generic `WorkspaceRecord` (what the index.v1.json ledger stores). */
function genericRecord(id: string, anchor: string) {
  return {
    schemaVersion: 1,
    id,
    title: `ws-${id}`,
    provider: { id: 'ssh', connectionRef: { id: 'host', alias: 'host' } },
    location: { kind: 'posix', root: `/srv/${id}` },
    anchor: { path: anchor, mode: 'managed' },
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
  }
}

async function migrated() {
  const dir = mkdtempSync(join(tmpdir(), 'hardssh-b9-'))
  const legacyPath = join(dir, 'legacy.json')
  const genericPath = join(dir, 'index.json')
  const reportPath = join(dir, 'migration-report.json')
  const anchorA = join(dir, 'anchors', 'a')
  const anchorB = join(dir, 'anchors', 'b')
  mkdirSync(anchorA, { recursive: true })
  mkdirSync(anchorB, { recursive: true })
  writeFileSync(legacyPath, JSON.stringify([record('a', anchorA), record('b', anchorB)]), 'utf8')
  await migrateLegacySshLedger({ mode: 'generic', legacyPath, genericPath, reportPath })
  return { dir, legacyPath, genericPath, reportPath, anchorA, anchorB }
}

describe('B9 ledger recovery', () => {
  it('moves a corrupt ledger aside before migration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hardssh-b9-corrupt-'))
    const legacyPath = join(dir, 'legacy.json')
    const genericPath = join(dir, 'index.json')
    const anchor = join(dir, 'anchors', 'a')
    mkdirSync(anchor, { recursive: true })
    writeFileSync(legacyPath, JSON.stringify([record('a', anchor)]), 'utf8')
    writeFileSync(genericPath, '{ truncated', 'utf8')
    await expect(migrateLegacySshLedger({ mode: 'generic', legacyPath, genericPath })).resolves.toBeDefined()
    expect(JSON.parse(readFileSync(genericPath, 'utf8'))).toHaveLength(1)
    expect(readdirSync(dir).some(name => name.startsWith('index.json.corrupt-'))).toBe(true)
  })

  it('recovers a healthy .last-good that lacks a frozen marker id (no resurrected workspace)', async () => {
    const { dir, legacyPath, genericPath } = await migrated()
    const current = JSON.parse(readFileSync(genericPath, 'utf8')) as unknown as Array<ReturnType<typeof record>>
    const anchorC = join(dir, 'anchors', 'c')
    mkdirSync(anchorC, { recursive: true })
    // User deleted B and created C after migration.
    const newer = [current[0]!, genericRecord('c', anchorC)]
    writeFileSync(genericPath, JSON.stringify(newer, null, 2), 'utf8')
    writeFileSync(`${genericPath}.last-good`, JSON.stringify(newer, null, 2), 'utf8')
    writeFileSync(genericPath, '{ truncated', 'utf8')

    const result = await recoverGenericLedger({ genericPath, legacyPath, expectedIds: ['a', 'b'] })
    expect(result.recovered).toBe(true)
    expect(result.source).toBe('last-good')
    const restored = JSON.parse(readFileSync(genericPath, 'utf8')) as Array<{ id: string }>
    expect(restored.map(item => item.id)).toEqual(['a', 'c'])
    // The corrupt bytes were kept aside.
    expect(readdirSync(dir).some(name => name.startsWith('index.json.corrupt-'))).toBe(true)
  })

  it('recovers a valid .backup-* snapshot ahead of the frozen marker ids', async () => {
    const { dir, legacyPath, genericPath } = await migrated()
    const current = JSON.parse(readFileSync(genericPath, 'utf8')) as unknown as Array<ReturnType<typeof record>>
    const anchorC = join(dir, 'anchors', 'c')
    mkdirSync(anchorC, { recursive: true })
      const snapshot = [current[0]!, genericRecord('c', anchorC)]
      // migrated() leaves a rolling `.last-good` behind; remove it so the backup
      // snapshot is the only recovery source.
      rmSync(`${genericPath}.last-good`, { force: true })
      writeFileSync(`${genericPath}.backup-2026-01-01T00-00-00-000Z`, JSON.stringify(snapshot, null, 2), 'utf8')
    writeFileSync(genericPath, '{ truncated', 'utf8')

    const result = await recoverGenericLedger({ genericPath, legacyPath, expectedIds: ['a', 'b'] })
    expect(result.recovered).toBe(true)
    expect(result.source).toBe('backup')
    expect((JSON.parse(readFileSync(genericPath, 'utf8')) as Array<{ id: string }>).map(item => item.id)).toEqual(['a', 'c'])
  })

  it('still checks the legacy re-import tier against the expected ids', async () => {
    const { legacyPath, genericPath, dir } = await migrated()
    rmSync(`${genericPath}.last-good`, { force: true })
    writeFileSync(genericPath, '{ truncated', 'utf8')
    const result = await recoverGenericLedger({ genericPath, legacyPath, expectedIds: ['a', 'c'] })
    // The legacy source holds a/b, not the expected c → rejected, not written.
    expect(result.recovered).toBe(false)
    expect(result.reason ?? '').toContain('legacy source is insufficient')
    expect(existsSync(join(dir, 'index.json.tmp'))).toBe(false)
  })
})
