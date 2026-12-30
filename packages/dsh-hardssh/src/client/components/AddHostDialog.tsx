/**
 * Create-host entry used by the workspace directory flow. Delegates entirely
 * to HostFormDialog so there is one validation and form implementation.
 */

import type { HostPayload, SshHostSummary } from '../../ssh/protocol.ts'
import { HostFormDialog, type HostFormApi } from '../ssh/panel/HostFormDialog.tsx'

export interface AddHostDialogProps {
  createHost: (payload: HostPayload) => Promise<SshHostSummary>
  onClose: () => void
  onSaved: (host: SshHostSummary) => void
}

export function AddHostDialog({ createHost, onClose, onSaved }: AddHostDialogProps) {
  const api: HostFormApi = {
    createHost,
    // The add dialog never edits an existing host.
    updateHost: async () => { throw new Error('updateHost is unavailable in AddHostDialog') },
  }
  return <HostFormDialog api={api} onClose={onClose} onSaved={onSaved} />
}
