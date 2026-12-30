/**
 * Unified client localization surface for workspace + SSH operations copy.
 * Both dictionaries use `{name}` placeholders. `bindLocale(ctx.locale)` makes
 * React surfaces repaint when the DSH active locale changes.
 */

import { useSyncExternalStore } from 'react'
import { en as workspaceEn, zh as workspaceZh, type WorkspaceKey } from './locales.ts'
import { en as sshEn, zh as sshZh, type SshKey } from './ssh/locales.ts'

export type I18nKey = WorkspaceKey | SshKey
export type TranslateValues = Record<string, string | number>

const zh: Record<I18nKey, string> = { ...sshZh, ...workspaceZh }
const en: Record<I18nKey, string> = { ...sshEn, ...workspaceEn }

let activeLanguage: 'zh' | 'en' = typeof document !== 'undefined'
  && document.documentElement.lang?.toLowerCase().startsWith('zh')
  ? 'zh'
  : 'en'
let revision = 0
const listeners = new Set<() => void>()

function notify(): void {
  revision += 1
  for (const listener of [...listeners]) {
    try { listener() } catch { /* listener isolation */ }
  }
}

/** Switch the active dictionary (fallback and tests). */
export function setLanguage(zhMode: boolean): void {
  const next = zhMode ? 'zh' : 'en'
  if (next === activeLanguage) return
  activeLanguage = next
  notify()
}

function applyLocaleId(id: unknown): void {
  const next = typeof id === 'string' && id.toLowerCase().startsWith('en') ? 'en' : 'zh'
  if (next === activeLanguage) return
  activeLanguage = next
  notify()
}

export interface LocaleRuntimeLike {
  getLocale?(): { active?: string } | undefined
  getSnapshot?(): { active?: string } | undefined
  subscribe(listener: () => void): () => void
}

/** Bind a DSH client locale service so language switches rerender tt() consumers. */
export function bindLocale(locale: LocaleRuntimeLike): () => void {
  const read = (): void => {
    const snapshot = locale.getLocale?.() ?? locale.getSnapshot?.()
    applyLocaleId(snapshot?.active)
  }
  read()
  return locale.subscribe(read)
}

/** Resolve one copy key with optional `{name}` substitution. */
export function tt(key: I18nKey, values?: TranslateValues): string {
  const dictionary = activeLanguage === 'zh' ? zh : en
  let text = dictionary[key] ?? zh[key] ?? key
  if (values !== undefined) {
    for (const [name, value] of Object.entries(values)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}

/** Human-readable error text from an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Subscribe to active-language revisions. */
export function subscribeI18n(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getI18nRevision(): number {
  return revision
}

/** Call from a React surface to repaint on locale changes. */
export function useI18nRevision(): number {
  return useSyncExternalStore(subscribeI18n, getI18nRevision, getI18nRevision)
}
