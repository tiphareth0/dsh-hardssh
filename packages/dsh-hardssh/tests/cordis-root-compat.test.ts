/**
 * Cordis 4.3 (DSH 0.4.0-rc.2) removed the plain `ctx.root` property: the root
 * context is reachable only through the `Context.root` symbol, and touching
 * `ctx.root` through the service proxy throws "cannot get property root without
 * inject". watchSecretStorageDrift runs during apply(), so the old access broke
 * the whole plugin activation.
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { watchSecretStorageDrift } from '../src/index.ts'

describe('watchSecretStorageDrift (Cordis 4.3 root)', () => {
  it('uses the root symbol, never the removed string property, and reports drift', () => {
    let listener: ((ns: string, next: unknown) => void) | undefined
    const root = {
      on: vi.fn((event: string, callback: (ns: string, next: unknown) => void) => {
        expect(event).toBe('settings/updated')
        listener = callback
        return () => {}
      }),
    }
    const target = {
      get: (key: string) => (key === 'settings' ? { get: () => ({ secretStorage: 'none' }) } : undefined),
      effect: (callback: () => unknown) => { callback(); return () => {} },
      [Context.root]: root,
    }
    const ctx = new Proxy(target as unknown as Context, {
      get(object, property, receiver) {
        if (property === 'root') throw new Error('cannot get property "root" without inject')
        return Reflect.get(object, property, receiver)
      },
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(() => watchSecretStorageDrift(ctx, 'none')).not.toThrow()
      expect(root.on).toHaveBeenCalledTimes(1)
      expect(warn).not.toHaveBeenCalled()
      listener?.('dsh-ssh', { secretStorage: 'none' })
      expect(warn).not.toHaveBeenCalled()
      listener?.('dsh-ssh', { secretStorage: 'vault' })
      expect(warn).toHaveBeenCalledTimes(1)
      // Deduplicated: the same drift message is reported once.
      listener?.('dsh-ssh', { secretStorage: 'vault' })
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('stays quiet on DSH 0.4 SettingsForms (no legacy get/installSection)', () => {
    const target = {
      get: (key: string) => (key === 'settings' ? { configure: () => undefined, describe: () => [] } : undefined),
      effect: () => () => {},
    }
    const ctx = target as unknown as Context
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    try {
      expect(() => watchSecretStorageDrift(ctx, 'none')).not.toThrow()
      expect(warn).not.toHaveBeenCalled()
      expect(debug).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      debug.mockRestore()
    }
  })
})
