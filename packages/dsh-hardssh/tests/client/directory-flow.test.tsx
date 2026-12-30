// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DirectoryFlow, type DirectoryFlowInjected } from '../../src/client/directory-flow.tsx'
import { setLanguage } from '../../src/client/i18n.ts'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const host = (alias: string) => ({ alias, host: `${alias}.example`, port: 22, user: 'root' })

beforeEach(() => { setLanguage(false) })

afterEach(() => {
  document.body.innerHTML = ''
})

describe('DirectoryFlow request sequencing', () => {
  it('ignores stale host/directory results and disables path-changing controls while browsing', async () => {
    const firstHosts = deferred<ReturnType<typeof host>[]>()
    const secondHosts = deferred<ReturnType<typeof host>[]>()
    const pendingDirectory = deferred<{ path: string; entries: [] }>()
    const listHosts = vi.fn()
      .mockReturnValueOnce(firstHosts.promise)
      .mockReturnValueOnce(secondHosts.promise)
      .mockResolvedValue([host('newest')])
    const listRemoteDir = vi.fn(() => pendingDirectory.promise)
    const injected: DirectoryFlowInjected = {
      pickDirectory: vi.fn(async () => null),
      createSshWorkspace: vi.fn(),
      listHosts,
      createHost: vi.fn(),
      listRemoteDir,
      ensureConnected: vi.fn(async () => true),
    }
    const callbacks = {
      busy: false,
      onPicked: vi.fn(),
      onCancel: vi.fn(),
      onError: vi.fn(),
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => { root.render(<DirectoryFlow open {...callbacks} {...injected} />) })
    await act(async () => { root.render(<DirectoryFlow open={false} {...callbacks} {...injected} />) })
    await act(async () => { root.render(<DirectoryFlow open {...callbacks} {...injected} />) })
    await act(async () => { secondHosts.resolve([host('newest')]) })
    await act(async () => { firstHosts.resolve([host('stale')]) })

    let menu = document.querySelector<HTMLElement>('[data-ssh-workspace-flow-menu]')!
    await act(async () => { menu.querySelectorAll<HTMLButtonElement>('button')[1].click() })
    let select = menu.querySelector<HTMLSelectElement>('select')!
    expect([...select.options].map(option => option.value)).toContain('newest')
    expect([...select.options].map(option => option.value)).not.toContain('stale')

    await act(async () => {
      select.value = 'newest'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    menu = document.querySelector<HTMLElement>('[data-ssh-workspace-flow-menu]')!
    const sshButtons = menu.querySelectorAll<HTMLButtonElement>('button')
    await act(async () => { sshButtons[1].click() })

    menu = document.querySelector<HTMLElement>('[data-ssh-workspace-flow-menu]')!
    select = menu.querySelector<HTMLSelectElement>('select')!
    const pathInput = menu.querySelectorAll<HTMLInputElement>('input')[0]
    expect(select.disabled).toBe(true)
    expect(pathInput.disabled).toBe(true)
    for (const button of menu.querySelectorAll<HTMLButtonElement>('button')) expect(button.disabled).toBe(true)

    // Closing invalidates the outstanding directory request. Its late result
    // must not leak into the next opening.
    await act(async () => { root.render(<DirectoryFlow open={false} {...callbacks} {...injected} />) })
    await act(async () => { root.render(<DirectoryFlow open {...callbacks} {...injected} />) })
    await act(async () => { pendingDirectory.resolve({ path: '/stale/path', entries: [] }) })
    menu = document.querySelector<HTMLElement>('[data-ssh-workspace-flow-menu]')!
    await act(async () => { menu.querySelectorAll<HTMLButtonElement>('button')[1].click() })
    expect(menu.querySelector<HTMLInputElement>('input')!.value).toBe('')
    expect(callbacks.onError).not.toHaveBeenCalled()

    await act(async () => { root.unmount() })
  })

  describe('DirectoryFlow SSH browse early-exit regressions', () => {
    async function mountOnSshView(
      listRemoteDir: ReturnType<typeof vi.fn>,
      ensureConnected = vi.fn(async () => true),
    ) {
      const injected: DirectoryFlowInjected = {
        pickDirectory: vi.fn(async () => null),
        createSshWorkspace: vi.fn(),
        listHosts: vi.fn(async () => [host('web-01')]),
        createHost: vi.fn(),
        listRemoteDir,
        ensureConnected,
      }
      const callbacks = { busy: false, onPicked: vi.fn(), onCancel: vi.fn(), onError: vi.fn() }
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      await act(async () => { root.render(<DirectoryFlow open {...callbacks} {...injected} />) })
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
      let menu = document.querySelector<HTMLElement>('[data-ssh-workspace-flow-menu]')!
      await act(async () => { menu.querySelectorAll<HTMLButtonElement>('button')[1].click() })
      menu = document.querySelector<HTMLElement>('[data-ssh-workspace-flow-menu]')!
      const select = menu.querySelector<HTMLSelectElement>('select')!
      await act(async () => {
        select.value = 'web-01'
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      return { root, container, menu: () => document.querySelector<HTMLElement>('[data-ssh-workspace-flow-menu]')! }
    }

    it('probes again after the third ensureConnected() instead of reporting needConnect', async () => {
      const listRemoteDir = vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error('need password'), { code: 'NEEDS_PASSWORD' }))
        .mockRejectedValueOnce(Object.assign(new Error('need password'), { code: 'NEEDS_PASSWORD' }))
        .mockRejectedValueOnce(Object.assign(new Error('need password'), { code: 'NEEDS_PASSWORD' }))
        .mockResolvedValueOnce({ path: '/final/dir', entries: [] })
      const ensureConnected = vi.fn(async () => true)
      const { root, container, menu } = await mountOnSshView(listRemoteDir, ensureConnected)
      await act(async () => {
        menu().querySelectorAll<HTMLButtonElement>('button')[1].click()
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      expect(listRemoteDir).toHaveBeenCalledTimes(4)
      expect(ensureConnected).toHaveBeenCalledTimes(3)
      // DirectoryFlow renders through a portal into document.body.
      expect(document.body.textContent).toContain('/final/dir')
      await act(async () => { root.unmount() })
    })

    it('restores the pre-browse dirPath when the browse view Cancel button is clicked', async () => {
      const listRemoteDir = vi.fn(async () => ({ path: '/browse/level', entries: [] }))
      const { root, menu } = await mountOnSshView(listRemoteDir)
      const input = menu().querySelectorAll<HTMLInputElement>('input')[0]!
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        setter.call(input, '/original/path')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => {
        menu().querySelectorAll<HTMLButtonElement>('button')[1].click()
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      expect(menu().textContent).toContain('/browse/level')
      // Browsing view: Up, Cancel, UseThisDir (there are no directory rows).
      await act(async () => { menu().querySelectorAll<HTMLButtonElement>('button')[1].click() })
      expect(menu().querySelectorAll<HTMLInputElement>('input')[0]!.value).toBe('/original/path')
      await act(async () => { root.unmount() })
    })
  })
})

describe('DirectoryFlow local branch robustness', () => {
  /** Mount the flow open, with the given picker behaviour, and return helpers. */
  async function mount(pickDirectory: DirectoryFlowInjected['pickDirectory'], withOnError = true) {
    const injected: DirectoryFlowInjected = {
      pickDirectory,
      createSshWorkspace: vi.fn(),
      listHosts: vi.fn(async () => []),
      createHost: vi.fn(),
      listRemoteDir: vi.fn(),
      ensureConnected: vi.fn(async () => true),
    }
    const onError = vi.fn()
    const onPicked = vi.fn()
    const onCancel = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const props = {
      open: true,
      busy: false,
      onPicked,
      onCancel,
      ...(withOnError ? { onError } : {}),
    }
    await act(async () => { root.render(<DirectoryFlow {...props} {...injected} />) })
    const menu = () => document.querySelector<HTMLElement>('[data-ssh-workspace-flow-menu]')!
    return { root, menu, onError, onPicked, onCancel }
  }

  it('shows a visible waiting state instead of an empty dropdown while the picker is open', async () => {
    const pending = deferred<string | null>()
    const { root, menu } = await mount(() => pending.promise)
    // First entry is "Local workspace…" (the reported click target).
    await act(async () => { menu().querySelectorAll<HTMLButtonElement>('button')[0].click() })
    // The regression: this used to render a zero-content white strip. Locale is
    // whatever the dictionary default is, so assert structure, not copy.
    expect(menu().querySelector('[role="status"]')).not.toBeNull()
    expect((menu().textContent ?? '').trim().length).toBeGreaterThan(0)
    await act(async () => { pending.resolve('/tmp/picked') })
    await act(async () => { root.unmount() })
  })

  it('surfaces a synchronous picker failure instead of swallowing it', async () => {
    // Exactly the shipped kernel bug: the service method did not exist, so the
    // call threw before returning a promise.
    const throwing = ((): Promise<string> => {
      throw new TypeError('ctx.workspaces.pickDirectory is not a function')
    }) as DirectoryFlowInjected['pickDirectory']
    const { root, menu, onError } = await mount(throwing)
    await act(async () => { menu().querySelectorAll<HTMLButtonElement>('button')[0].click() })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(String(onError.mock.calls[0]?.[0])).toContain('pickDirectory is not a function')
    // The menu is re-armed rather than left in the empty waiting state.
    expect(menu().querySelector('[role="status"]')).toBeNull()
    expect(menu().querySelectorAll('button').length).toBeGreaterThanOrEqual(2)
    await act(async () => { root.unmount() })
  })

  it('keeps the message inside the dropdown when the owner provides no onError', async () => {
    const throwing = ((): Promise<string> => {
      throw new Error('no picker service')
    }) as DirectoryFlowInjected['pickDirectory']
    const { root, menu } = await mount(throwing, false)
    await act(async () => { menu().querySelectorAll<HTMLButtonElement>('button')[0].click() })
    expect(menu().textContent).toContain('no picker service')
    await act(async () => { root.unmount() })
  })

  it('refuses a filesystem root before the host stores an unopenable workspace', async () => {
    // Reported: a workspace created at C:\ can never open a session, because
    // the kernel's mkdir(cwd, {recursive:true}) gets EPERM on a drive root.
    const { root, menu, onError, onPicked } = await mount(async () => 'C:\\')
    await act(async () => { menu().querySelectorAll<HTMLButtonElement>('button')[0].click() })
    expect(onPicked).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(String(onError.mock.calls[0]?.[0])).toMatch(/root/i)
    await act(async () => { root.unmount() })
  })

  it('trims a trailing separator before handing the path to the owner', async () => {
    const { root, menu, onPicked } = await mount(async () => 'C:\\projects\\')
    await act(async () => { menu().querySelectorAll<HTMLButtonElement>('button')[0].click() })
    expect(onPicked).toHaveBeenCalledWith('C:\\projects')
    await act(async () => { root.unmount() })
  })

  it('treats a null result as a cancel, not as a pick', async () => {
    const { root, menu, onCancel, onPicked } = await mount(async () => null)
    await act(async () => { menu().querySelectorAll<HTMLButtonElement>('button')[0].click() })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onPicked).not.toHaveBeenCalled()
    await act(async () => { root.unmount() })
  })
})
