/** Path-gate tests for the SSH workspace projection store. */
import { describe, expect, it } from 'vitest'
import { BackendError, isInside } from '../src/runtime/workspace-projection.ts'

describe('isInside', () => {
  it('gates POSIX prefixes accurately', () => {
    expect(isInside('/home/u', '/home/u/a')).toBe(true)
    expect(isInside('/home/u', '/home/u')).toBe(true)
    expect(isInside('/home/u', '/home/u2')).toBe(false)
    expect(isInside('/home/u', '/home')).toBe(false)
    expect(isInside('/', '/etc/hosts')).toBe(true)
  })

  it('rejects non-POSIX roots', () => {
    expect(() => isInside('relative/root', '/a')).toThrow(BackendError)
    expect(() => isInside('C:\\win', '/a')).toThrow(BackendError)
  })
})
