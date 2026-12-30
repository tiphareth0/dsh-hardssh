/** M2.5: short-TTL SFTP metadata cache with targeted invalidation and LRU cap. */
import { describe, expect, it } from 'vitest'
import { SftpMetadataCache } from '../../src/ssh/sftp/cache.ts'

describe('SftpMetadataCache', () => {
  it('serves hits until TTL expiry and evicts the least-recently-used entry', () => {
    let now = 0
    const cache = new SftpMetadataCache({ ttlMs: 1500, maxEntries: 2, now: () => now })
    cache.set('h', 'stat', '/a', 1)
    cache.set('h', 'stat', '/b', 2)
    expect(cache.get('h', 'stat', '/a')).toBe(1) // refresh /a
    cache.set('h', 'stat', '/c', 3) // evicts /b
    expect(cache.get('h', 'stat', '/b')).toBeUndefined()
    expect(cache.get('h', 'stat', '/a')).toBe(1)
    now = 1500
    expect(cache.get('h', 'stat', '/a')).toBeUndefined()
    expect(cache.get('h', 'stat', '/c')).toBeUndefined()
  })

  it('invalidates the target, its parent and descendants on write', () => {
    const cache = new SftpMetadataCache()
    for (const [kind, path] of [
      ['stat', '/dir/sub'],
      ['list', '/dir'],
      ['list', '/dir/sub'],
      ['stat', '/dir/sub/deep'],
      ['stat', '/dir/sibling'],
      ['stat', '/other'],
    ] as const) cache.set('h', kind, path, path)
    cache.invalidatePath('h', '/dir/sub')
    expect(cache.get('h', 'stat', '/dir/sub')).toBeUndefined()
    expect(cache.get('h', 'list', '/dir')).toBeUndefined()
    expect(cache.get('h', 'list', '/dir/sub')).toBeUndefined()
    expect(cache.get('h', 'stat', '/dir/sub/deep')).toBeUndefined()
    // Siblings and other aliases' data remain cached.
    cache.set('other', 'stat', '/dir/file', 'other')
    cache.invalidatePath('h', '/dir/sub')
    expect(cache.get('h', 'stat', '/dir/sibling')).toBe('/dir/sibling')
    expect(cache.get('other', 'stat', '/dir/file')).toBe('other')
  })
})
