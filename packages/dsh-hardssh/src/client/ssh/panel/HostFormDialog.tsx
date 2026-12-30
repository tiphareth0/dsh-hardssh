/**
 * Host form dialog: create/edit one stored host entry. A fixed backdrop with
 * a centered card; Escape and backdrop clicks close it. Secrets (key path,
 * passphrase, password) are never pre-filled when editing (the API only
 * exposes the secret-free summary).
 */
import { useEffect, useState } from 'react'
import type { HostPayload, SshAuthKind, SshHostSummary } from '../../../ssh/protocol.ts'
import { errorMessage, tt, useI18nRevision } from '../../i18n.ts'
import css from './panel.module.css'

/** Minimal host API used by the shared form (SshApi satisfies it). */
export interface HostFormApi {
  createHost(payload: HostPayload): Promise<SshHostSummary>
  updateHost(alias: string, patch: HostPayload): Promise<SshHostSummary>
}

/** Host form dialog props. */
export interface HostFormDialogProps {
  api: HostFormApi
  /** The host being edited; null/undefined means create. */
  editing?: SshHostSummary | null
  onClose: () => void
  onSaved: (host: SshHostSummary) => void
}

/** The staged form values (all strings; parsed on save). */
interface FormState {
  alias: string
  host: string
  port: string
  user: string
  authKind: SshAuthKind
  keyPath: string
  passphrase: string
  password: string
  proxyJump: string
  description: string
  environment: string
  tags: string
  location: string
  /** Per-line regex rules for the command guard (one per line; #/blank ignored). */
  commandPolicy: string
  /** Command names denied after unwrap (one per line; `bash -c python …`/`sudo …`). */
  denyCommands: string
  /** Command names that override a denyCommands entry (one per line). */
  allowCommands: string
  /** Operator hint shown when a rule blocks a command. */
  policyHint: string
}

/** Split a comma-separated input into a trimmed, non-empty string list. */
function splitList(text: string): string[] {
  return text.split(',').map(part => part.trim()).filter(part => part !== '')
}

/** Initial form state: the summary's public fields plus empty secrets. */
function blankOf(editing: SshHostSummary | null | undefined): FormState {
  return {
    alias: editing?.alias ?? '',
    host: editing?.host ?? '',
    port: String(editing?.port ?? 22),
    user: editing?.user ?? '',
    authKind: editing?.auth ?? 'key',
    keyPath: '',
    passphrase: '',
    password: '',
    proxyJump: (editing?.proxyJump ?? []).join(', '),
    description: editing?.description ?? '',
    environment: editing?.environment ?? '',
    tags: (editing?.tags ?? []).join(', '),
    location: editing?.location ?? '',
    commandPolicy: (editing?.commandPolicy?.deny ?? []).join('\n'),
    denyCommands: (editing?.commandPolicy?.denyCommands ?? []).join('\n'),
    allowCommands: (editing?.commandPolicy?.allowCommands ?? []).join('\n'),
    policyHint: editing?.commandPolicy?.hint ?? '',
  }
}

/** The create/edit host modal. */
export function HostFormDialog({ api, editing, onClose, onSaved }: HostFormDialogProps) {
  useI18nRevision()
  const [form, setForm] = useState<FormState>(() => blankOf(editing))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Escape closes the dialog.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [onClose])

  const set = <K extends keyof FormState>(key: K, value: FormState[K]): void => {
    setForm(prev => ({ ...prev, [key]: value }))
  }

  const save = async (): Promise<void> => {
    const alias = form.alias.trim()
    const host = form.host.trim()
    const user = form.user.trim()
    if (alias === '' || host === '' || user === '') {
      setError(tt('form.required'))
      return
    }
    const port = Number(form.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError(tt('form.portInvalid'))
      return
    }
    // Secrets are never echoed back by the API: when editing and the secret
    // fields are left empty, the auth block is omitted so the stored
    // authentication is preserved.
    const secretEmpty = form.authKind === 'password'
      ? form.password === ''
      : form.keyPath.trim() === ''
    const auth: HostPayload['auth'] = editing != null && secretEmpty
      ? undefined
      : form.authKind === 'password'
        ? { kind: 'password', password: form.password }
        : { kind: 'key', keyPath: form.keyPath.trim(), passphrase: form.passphrase === '' ? undefined : form.passphrase }
    const payload: HostPayload = {
      host,
      port,
      user,
      auth,
      proxyJump: splitList(form.proxyJump),
      description: form.description.trim() === '' ? undefined : form.description.trim(),
      environment: form.environment.trim() === '' ? undefined : form.environment.trim(),
      tags: splitList(form.tags),
      location: form.location.trim() === '' ? undefined : form.location.trim(),
      // Command guard: the form is the truth. `deny` lines are regexes,
      // `denyCommands`/`allowCommands` are basenames (unwrapped before match);
      // a fully-empty form saves an empty policy, which clears any previous
      // guard (store.update overwrites the field when present).
      commandPolicy: {
        deny: form.commandPolicy
          .split('\n')
          .map(line => line.trim())
          .filter(line => line !== ''),
        ...(form.denyCommands.trim() === '' ? {} : {
          denyCommands: form.denyCommands
            .split('\n')
            .map(line => line.trim())
            .filter(line => line !== ''),
        }),
        ...(form.allowCommands.trim() === '' ? {} : {
          allowCommands: form.allowCommands
            .split('\n')
            .map(line => line.trim())
            .filter(line => line !== ''),
        }),
        ...(form.policyHint.trim() === '' ? {} : { hint: form.policyHint.trim() }),
      },
    }
    setSaving(true)
    setError(null)
    try {
      const saved = editing != null
        ? await api.updateHost(editing.alias, payload)
        : await api.createHost({ ...payload, alias })
      onSaved(saved)
    } catch (cause) {
      setError(errorMessage(cause))
      setSaving(false)
    }
  }

  return (
    <div className={css.modalBackdrop} onClick={onClose}>
      <div className={css.modal} role="dialog" aria-modal="true" onClick={event => { event.stopPropagation() }}>
        <div className={css.modalHeader}>
          <h3 className={css.modalTitle}>
            <span className={css.whaleMark} aria-hidden="true" />
            {editing != null ? tt('form.title.edit', { alias: editing.alias }) : tt('form.title.create')}
          </h3>
        </div>
        <div className={css.modalBody}>
        <div className={css.formRow}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.alias')}</span>
            <input className={css.input} value={form.alias} disabled={editing != null} onChange={event => { set('alias', event.target.value) }} />
            <span className={css.hint}>{tt('form.aliasHint')}</span>
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.host')}</span>
            <input className={css.input} value={form.host} onChange={event => { set('host', event.target.value) }} />
          </label>
        </div>
        <div className={css.formRow}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.port')}</span>
            <input className={css.input} type="number" min={1} max={65535} value={form.port} onChange={event => { set('port', event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.user')}</span>
            <input className={css.input} value={form.user} onChange={event => { set('user', event.target.value) }} />
          </label>
        </div>
        <div className={css.field}>
          <span className={css.fieldLabel}>{tt('form.auth')}</span>
          <div className={css.radioRow}>
            <label className={css.radioLabel}>
              <input type="radio" name="dsh-ssh-auth" checked={form.authKind === 'key'} onChange={() => { set('authKind', 'key') }} />
              {tt('form.auth.key')}
            </label>
            <label className={css.radioLabel}>
              <input type="radio" name="dsh-ssh-auth" checked={form.authKind === 'password'} onChange={() => { set('authKind', 'password') }} />
              {tt('form.auth.password')}
            </label>
          </div>
          {editing != null && <span className={css.hint}>{tt('form.authKeepHint')}</span>}
        </div>
        {form.authKind === 'key' ? (
          <div className={css.formRow}>
            <label className={css.field}>
              <span className={css.fieldLabel}>{tt('form.keyPath')}</span>
              <input className={css.input} value={form.keyPath} onChange={event => { set('keyPath', event.target.value) }} />
              <span className={css.hint}>{form.keyPath.trim() === '' ? tt('form.agentHint') : tt('form.keyPathHint')}</span>
            </label>
            <label className={css.field}>
              <span className={css.fieldLabel}>{tt('form.passphrase')}</span>
              <input className={css.input} type="password" value={form.passphrase} onChange={event => { set('passphrase', event.target.value) }} />
            </label>
          </div>
        ) : (
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.password')}</span>
            <input className={css.input} type="password" value={form.password} onChange={event => { set('password', event.target.value) }} />
            <span className={css.hint}>{tt('form.passwordHint')}</span>
          </label>
        )}
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('form.proxyJump')}</span>
          <input className={css.input} value={form.proxyJump} onChange={event => { set('proxyJump', event.target.value) }} />
          <span className={css.hint}>{tt('form.proxyJumpHint')}</span>
        </label>
        <div className={css.formRow}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.environment')}</span>
            <input className={css.input} value={form.environment} onChange={event => { set('environment', event.target.value) }} />
            <span className={css.hint}>{tt('form.environmentHint')}</span>
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.location')}</span>
            <input className={css.input} value={form.location} onChange={event => { set('location', event.target.value) }} />
          </label>
        </div>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('form.description')}</span>
          <input className={css.input} value={form.description} onChange={event => { set('description', event.target.value) }} />
        </label>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('form.tags')}</span>
          <input className={css.input} value={form.tags} onChange={event => { set('tags', event.target.value) }} />
          <span className={css.hint}>{tt('form.tagsHint')}</span>
        </label>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('form.commandPolicy')}</span>
          <textarea
            className={css.textarea}
            rows={5}
            spellCheck={false}
            value={form.commandPolicy}
            data-test="host-command-policy"
            onChange={event => { set('commandPolicy', event.target.value) }}
          />
          <span className={css.hint}>{tt('form.commandPolicyHint')}</span>
        </label>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('form.denyCommands')}</span>
          <textarea
            className={css.textarea}
            rows={4}
            spellCheck={false}
            value={form.denyCommands}
            data-test="host-deny-commands"
            onChange={event => { set('denyCommands', event.target.value) }}
          />
          <span className={css.hint}>{tt('form.denyCommandsHint')}</span>
        </label>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('form.allowCommands')}</span>
          <textarea
            className={css.textarea}
            rows={2}
            spellCheck={false}
            value={form.allowCommands}
            data-test="host-allow-commands"
            onChange={event => { set('allowCommands', event.target.value) }}
          />
          <span className={css.hint}>{tt('form.allowCommandsHint')}</span>
        </label>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('form.policyHint')}</span>
          <input className={css.input} value={form.policyHint} data-test="host-policy-hint" onChange={event => { set('policyHint', event.target.value) }} />
          <span className={css.hint}>{tt('form.policyHintHint')}</span>
        </label>
        {error !== null && <p className={css.formError}>{tt('common.error', { error })}</p>}
        </div>
        <div className={css.modalFooter}>
          <button type="button" className={css.modalGhost} disabled={saving} onClick={onClose}>{tt('form.cancel')}</button>
          <button type="button" className={css.modalPrimary} disabled={saving} data-test="host-form-save" onClick={() => { void save() }}>{tt('form.save')}</button>
        </div>
      </div>
    </div>
  )
}
