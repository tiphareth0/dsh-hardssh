/**
 * Sidebar workspace-row augmentation: labels every host workspace row whose
 * title matches an SSH-bound workspace with a compact remote badge
 * (`alias @ remoteRoot`), so a glance tells a local workspace from a remote
 * one. Pure DOM-level extension (the sidebar shell exposes no slot for row
 * decoration), following the dsh-ssh sidebar-entry precedent: a
 * MutationObserver self-heals when React re-renders displace the injected
 * badge.
 *
 * The row title alone matches: SSH-bound workspace titles are unique enough
 * in practice (the ledger title is what the row shows). A title match against
 * `~/.dsh/ssh-workspaces/<id>` anchors also works when the host picks that
 * default title.
 *
 * @module dsh-hardssh/client/workspace-badges
 */

import { anchorLabels, replaceAnchorPaths } from './anchor-display.ts'

const PROJECT_ROW_SELECTOR = '[class*="projectRow"]'
const TITLE_SELECTOR = '[class*="title"]'
/** Merge bursts of DOM mutations (streaming output, React updates) into one scan. */
const MUTATION_DEBOUNCE_MS = 150

/** Disposer plus an in-place connection-state update (no observer/remount). */
export interface WorkspaceBadgesHandle {
  (): void
  updateConnections(connected?: ReadonlySet<string>, connecting?: ReadonlySet<string>): void
}

/** Render a small remote badge element. The cloud icon marks "remote";
 *  connected servers render in DeepSeek blue, disconnected stay gray; a
 *  connecting server rotates a small spinner instead. The tooltip shows the
 *  REMOTE directory plus the server, e.g. `/data/app (prod-01)`. */
export function makeBadge(
  alias: string,
  remoteRoot: string,
  state: 'connected' | 'disconnected' | 'connecting',
): HTMLElement {
  const badge = document.createElement('span')
  badge.dataset.sshBadge = state
  badge.title = `${remoteRoot}（${alias}）`
  badge.setAttribute(
    'style',
    state === 'connected'
      ? 'display:inline-flex;align-items:center;gap:3px;margin-left:6px;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px;color:#1476E6;border:1px solid #1476E6;border-radius:999px;padding:0 6px;background:#D4E0F7;flex:none'
      : 'display:inline-flex;align-items:center;gap:3px;margin-left:6px;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.75));border:1px solid var(--dsw-alias-line-secondary,rgba(128,128,128,.28));border-radius:999px;padding:0 6px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.10));flex:none',
  )
  const icon = document.createElement('span')
  icon.setAttribute('style', 'display:inline-flex;flex:none;line-height:1')
  if (state === 'connecting') {
    // CSS border spinner that rotates until the connect probe settles.
    icon.innerHTML =
      '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" aria-hidden="true" style="animation:dsh-hardssh-spin 0.9s linear infinite">'
      + '<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-opacity="0.25" stroke-width="3"></circle>'
      + '<path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="3" stroke-linecap="round"></path>'
      + '</svg>'
  } else {
    icon.innerHTML = '<svg viewBox="0 0 1024 1024" width="11" height="11" fill="currentColor" aria-hidden="true"><path d="M743.936 758.499556h-273.066667c-17.066667 0-34.133333-17.066667-34.133333-34.133334s17.066667-34.133333 34.133333-34.133333h273.066667c28.444444 0 153.6-5.688889 153.6-130.844445 0-142.222222-153.6-164.977778-159.288889-164.977777-17.066667 0-28.444444-11.377778-28.444444-22.755556-22.755556-85.333333-108.088889-142.222222-193.422223-130.844444-136.533333 0-176.355556 79.644444-199.111111 164.977777-5.688889 5.688889-22.755556 17.066667-39.822222 17.066667 0 0-153.6 5.688889-153.6 142.222222 0 119.466667 130.844444 125.155556 153.6 125.155556 17.066667 0 34.133333 17.066667 34.133333 34.133333s-17.066667 34.133333-34.133333 34.133334c-113.777778 0-227.555556-62.577778-227.555555-193.422223 0-142.222222 119.466667-204.8 199.111111-210.488889 22.755556-68.266667 79.644444-193.422222 261.688889-193.422222 113.777778-11.377778 216.177778 56.888889 256 164.977778 79.644444 17.066667 199.111111 79.644444 199.111111 233.244444 5.688889 136.533333-108.088889 199.111111-221.866667 199.111112z"/><path d="M573.269333 866.588444c-11.377778 0-17.066667-5.688889-22.755555-11.377777l-108.088889-108.088889c-5.688889-5.688889-11.377778-17.066667-11.377778-22.755556s5.688889-17.066667 11.377778-22.755555l108.088889-108.088889c11.377778-11.377778 34.133333-11.377778 51.2 0 11.377778 11.377778 11.377778 34.133333 0 51.2l-79.644445 79.644444 79.644445 79.644445c11.377778 11.377778 11.377778 34.133333 0 51.2-5.688889 5.688889-17.066667 11.377778-28.444445 11.377777z"/></svg>'
  }
  const label = document.createElement('span')
  label.textContent = alias
  label.setAttribute('style', 'font-weight:400')
  badge.append(icon, label)
  return badge
}

/** Inject the spinner keyframe once per document (idempotent). */
function ensureSpinnerStyle(): void {
  if (document.getElementById('dsh-hardssh-spinner-style') !== null) return
  const style = document.createElement('style')
  style.id = 'dsh-hardssh-spinner-style'
  style.textContent = '@keyframes dsh-hardssh-spin { to { transform: rotate(360deg); } }'
  document.head.append(style)
}

/**
 * Mount the row-decoration pass. Queries the sidebar for project rows and
 * appends a remote badge when the row's title belongs to an SSH workspace.
 * Badges of aliases in `connected` render blue, others gray. Self-heals via
 * MutationObserver on the sidebar container (rows re-render on
 * session/workspace changes).
 * @param workspaces - the SSH workspace records (id/title/alias/remoteRoot).
 * @param connected - aliases with a live pooled connection (badge coloring).
 * @param connecting - aliases currently probing/connecting (spinner badge).
 * @param byWorkspaceId - shell workspace id → the SSH record owning it. A native
 *   rename changes the row's title but not its `data-row-key`, so matching by id
 *   keeps the badge through a rename (the title lookup stays as a fallback).
 * @returns disposer.
 */
export function mountWorkspaceBadges(
  workspaces: Array<{ id: string; title: string; alias: string; remoteRoot: string; anchorPath?: string }>,
  connected?: ReadonlySet<string>,
  connecting?: ReadonlySet<string>,
  byWorkspaceId?: ReadonlyMap<string, { alias: string; remoteRoot: string }>,
): WorkspaceBadgesHandle {
  let connectedSet = connected
  let connectingSet = connecting
  const byTitle = new Map<string, { alias: string; remoteRoot: string }>()
  const titleCounts = new Map<string, number>()
  for (const workspace of workspaces) {
    byTitle.set(workspace.title, workspace)
    titleCounts.set(workspace.title, (titleCounts.get(workspace.title) ?? 0) + 1)
  }
  // Local anchor (and its forward-slash spelling) → the remote label the shell
  // hover card should display; shared with the file-panel address rewrite.
  const labels = anchorLabels(workspaces)
  ensureSpinnerStyle()

  /** Decorate one project row: mount/replace the badge with the row's live
   *  connection state (connected / connecting / disconnected).
   *
   *  The row tooltip is NOT ours to own any more. The shell renders its own
   *  styled bubble showing the workspace PATH — the local anchor for an SSH
   *  workspace — and an extra `<title>` here produced a SECOND tooltip (the
   *  remote label) right after it. Instead the shell's bubble text is rewritten
   *  by `patchTooltips()`, so there is exactly one tooltip and it shows the
   *  remote directory. A stale `<title>` left by an older build of this plugin
   *  is cleared here so an upgraded session heals without a reload. */
  const decorate = (row: HTMLElement): void => {
    const titleEl = row.querySelector<HTMLElement>(TITLE_SELECTOR)
    if (titleEl === null || titleEl === undefined) return
    // The shell's row is `projectRow > [slot, slot, projectText > title, rowActions]`.
    // The badge used to be appended INSIDE the `title` text span, so a long name
    // pushed it past the row's edge and the sidebar's overflow clipped it away —
    // the "long name hides the badge" symptom. It now sits as a flex sibling right
    // after `projectText`, so the title truncates instead of the badge vanishing.
    const projectText = titleEl.closest<HTMLElement>('[class*="projectText"]')
    const existing = row.querySelector<HTMLElement>('[data-ssh-badge]')
    // An older build may have left the badge inside the title span: remove it
    // BEFORE reading the title text, or the lookup below would see the badge's
    // own label and never match the workspace.
    if (existing !== null && titleEl.contains(existing)) existing.remove()
    // The shell tags every workspace row with `data-row-key="workspace:<id>"`;
    // that id survives a rename, so prefer it over the (renamable) title.
    const rowKey = row.getAttribute('data-row-key') ?? ''
    const rowWorkspaceId = rowKey.startsWith('workspace:') ? rowKey.slice('workspace:'.length) : undefined
    const title = titleEl.textContent?.trim() ?? ''
    // Title matching is a FALLBACK and only when the title is unambiguous: two
    // workspaces may share a name, and a title-keyed map would then put the other
    // workspace's alias/remote on this row (the same-name bug).
    const titleTarget = (titleCounts.get(title) ?? 0) === 1 ? byTitle.get(title) : undefined
    const target = (rowWorkspaceId === undefined ? undefined : byWorkspaceId?.get(rowWorkspaceId)) ?? titleTarget
    if (target === undefined) return
    // Heal a title this plugin used to set, and drop a shell-provided <title>
    // whose text is the local anchor (that would be a native duplicate of the
    // bubble `patchTooltips` already fixes).
    if (row.title !== '') row.removeAttribute('title')
    const stale = titleEl.getAttribute('title')
    if (stale !== null && replaceAnchorPaths(stale, labels) !== stale) titleEl.removeAttribute('title')
    const state = connectingSet?.has(target.alias) === true
      ? 'connecting'
      : connectedSet?.has(target.alias) === true ? 'connected' : 'disconnected'
    if (existing !== null && existing.isConnected) {
      // Update the existing badge in place so a connect-state flip (spinner ⇄
      // cloud) is visible without remounting the whole row.
      if (existing.dataset.sshBadge !== state) {
        existing.replaceWith(makeBadge(target.alias, target.remoteRoot, state))
      }
      return
    }
    const badge = makeBadge(target.alias, target.remoteRoot, state)
    if (projectText !== null) projectText.after(badge)
    else titleEl.appendChild(badge)
  }

  /** Rewrite the shell's hover card: its `hoverPath` row prints the workspace
   *  PATH — the local anchor for an SSH workspace — which is meaningless to the
   *  user; show the remote directory instead.
   *
   *  dsh 0.2.1 renders this card as `WorkspaceHoverContent` with hashed classes
   *  (`…_hoverPath`, `…_hoverContent`), NOT a `role="tooltip"` bubble, so both
   *  shapes are matched. Runs on every observed mutation (the card mounts on
   *  hover) and is idempotent: once the text no longer contains an anchor
   *  nothing changes, so a React re-render either keeps the patched text or gets
   *  patched again. */
  const patchTooltips = (): void => {
    if (labels.size === 0) return
    const tips = document.querySelectorAll<HTMLElement>(
      '[class*="hoverPath"], [class*="hoverContent"], [role="tooltip"], [class*="tooltip"], [class*="Tooltip"]',
    )
    for (const tip of tips) {
      if (tip.closest('[data-ssh-workspace-flow-menu]') !== null) continue
      const walker = document.createTreeWalker(tip, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const value = node.nodeValue ?? ''
        const replaced = replaceAnchorPaths(value, labels)
        if (replaced !== value) node.nodeValue = replaced
      }
    }
  }

  /** Scan the sidebar column for project rows and decorate each. */
  const scan = (): void => {
    for (const row of document.querySelectorAll<HTMLElement>(PROJECT_ROW_SELECTOR)) {
      decorate(row)
    }
  }

  // Watch the whole document for the sidebar column arriving / re-rendering and
  // for the shell's tooltip bubble mounting on hover. Debounced: streaming
  // output must not scan the entire sidebar on every mutation.
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleScan = (): void => {
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      scan()
      patchTooltips()
    }, MUTATION_DEBOUNCE_MS)
  }
  const observer = new MutationObserver(scheduleScan)
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] })
  scan()
  patchTooltips()

  const dispose = (): void => {
    observer.disconnect()
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    debounceTimer = undefined
    // Remove injected badges.
    for (const badge of document.querySelectorAll<HTMLElement>('[data-ssh-badge]')) {
      badge.remove()
    }
  }
  const handle = dispose as WorkspaceBadgesHandle
  handle.updateConnections = (nextConnected, nextConnecting) => {
    connectedSet = nextConnected
    connectingSet = nextConnecting
    // Update badge state/color in place; the observer and its scan timer stay.
    scan()
  }
  return handle
}
