/**
 * SFTP facade. Channel caching, lease counting, timeouts, and transfers live
 * in channel.ts; file operations live in ops.ts; metadata caching lives in
 * cache.ts. This module preserves the engine-facing `SftpService` surface.
 */

import { SftpOperations } from './ops.ts'
import type { SftpClientAccess, SftpOptions } from './channel.ts'

export type {
  SftpClientAccess,
  SftpClientOptions,
  SftpOperationControl,
  SftpOptions,
} from './channel.ts'

export class SftpService extends SftpOperations {
  constructor(access: SftpClientAccess, sftpOpts: SftpOptions) {
    super(access, sftpOpts)
  }
}
