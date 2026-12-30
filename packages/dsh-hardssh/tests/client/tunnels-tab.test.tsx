// @vitest-environment jsdom
/** D2: TunnelsTab.refresh() must stay scoped to the selected alias. */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SshApi } from '../../src/client/ssh/api.ts'
import type { TunnelInfo } from '../../src/ssh/protocol.ts'
import { TunnelsTab } from '../../src/client/ssh/panel/TunnelsTab.tsx'

function tunnel(alias: string, id: string, localPort: number): TunnelInfo {
  return {
    id,
    alias,
    localPort,
    remoteHost: '127.0.0.1',
    remotePort: 5432,
    state: 'forwarding',
    startedAt: 1,
  }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('TunnelsTab refresh', () => {
  it('filters the refreshed list to the selected alias', async () => {
    const listTunnels = vi.fn()
      .mockResolvedValueOnce([tunnel('web-01', 't1', 15432)])
      .mockResolvedValue([tunnel('web-01', 't1', 15432), tunnel('db-01', 't2', 15433)])
    const stopTunnel = vi.fn(async () => true)
    const api = { listTunnels, stopTunnel } as unknown as SshApi
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => { root.render(<TunnelsTab api={api} alias="web-01" />) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    const rows = () => container.querySelectorAll<HTMLElement>('[data-state]')
    expect(rows()).toHaveLength(1)

    await act(async () => {
      rows()[0]!.querySelector('button')!.click()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(stopTunnel).toHaveBeenCalledWith('t1')
    expect(listTunnels).toHaveBeenCalledTimes(2)
    // Refresh used to replace the list unfiltered, leaking db-01's tunnel here.
    expect(rows()).toHaveLength(1)
    expect(container.textContent).toContain('web-01')
    expect(container.textContent).not.toContain('db-01')
    await act(async () => { root.unmount() })
  })
})
