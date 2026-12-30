// @vitest-environment jsdom
/** D5: DOM mutation passes are debounced and the file-path remap keeps a stable anchor marker. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountWorkspaceBadges } from '../../src/client/workspace-badges.ts'
import { mountWorkspaceFilesPathRemap } from '../../src/client/workspace-files-path.ts'

const disposers: Array<() => void> = []

function badgeRow(title: string): HTMLElement {
  const project = document.createElement('div')
  project.className = 'x_projectRow'
  const projectText = document.createElement('span')
  projectText.className = 'x_projectText'
  const titleEl = document.createElement('span')
  titleEl.className = 'x_title'
  titleEl.textContent = title
  projectText.appendChild(titleEl)
  project.append(projectText)
  return project
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('workspace DOM decoration debounce', () => {
  it('groups mutation bursts for 150ms before rescanning badges', async () => {
    vi.useFakeTimers()
    const handle = mountWorkspaceBadges([{ id: 'w1', title: 'proj', alias: 'host', remoteRoot: '/remote', anchorPath: '/anchor' }])
    disposers.push(handle)
    // No row at mount; append one later to trigger the observer.
    const row = badgeRow('proj')
    document.body.appendChild(row)
    await Promise.resolve()
    expect(row.querySelector('[data-ssh-badge]')).toBeNull()
    await vi.advanceTimersByTimeAsync(149)
    expect(row.querySelector('[data-ssh-badge]')).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(row.querySelector('[data-ssh-badge]')).not.toBeNull()

    // Connection updates apply in place without waiting for a DOM mutation.
    handle.updateConnections(new Set(['host']), new Set())
    expect(row.querySelector<HTMLElement>('[data-ssh-badge]')?.dataset.sshBadge).toBe('connected')
  })

  it('remaps a re-rendered file-panel path via data-hardssh-original-anchor, debounced', async () => {
    vi.useFakeTimers()
    const panel = document.createElement('div')
    panel.setAttribute('data-files-root', '/anchor')
    const pathEl = document.createElement('span')
    pathEl.className = 'path'
    pathEl.title = '/anchor'
    pathEl.textContent = '/anchor'
    panel.appendChild(pathEl)
    document.body.appendChild(panel)

    disposers.push(mountWorkspaceFilesPathRemap([{ anchorPath: '/anchor', remoteRoot: '/remote' }]))
    expect(pathEl.title).toBe('/remote')
    expect(pathEl.textContent).toBe('/remote')
    expect(pathEl.getAttribute('data-hardssh-original-anchor')).toBe('/anchor')

    // React re-renders the panel back to the anchor. The stable marker lets the
    // next scan find and rewrite it again (the title no longer equals the root).
    pathEl.title = '/anchor'
    pathEl.textContent = '/anchor'
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(149)
    expect(pathEl.title).toBe('/anchor')
    await vi.advanceTimersByTimeAsync(1)
    expect(pathEl.title).toBe('/remote')
    expect(pathEl.textContent).toBe('/remote')
  })
})
