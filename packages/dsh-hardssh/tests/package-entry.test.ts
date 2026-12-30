/** Public package entries after removing the retired ./base surface. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))

/** The manifest fields this suite asserts on. */
interface PackageManifest {
  exports: Record<string, { types?: string; default?: string }>
  files: string[]
}

/** Parsed package.json of @tiphareth/dsh-hardssh. */
function manifest(): PackageManifest {
  return JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as PackageManifest
}

describe('public package entries', () => {
  it('removed the retired ./base export and build artifact', () => {
    const exports = manifest().exports
    expect(exports['./base']).toBeUndefined()
    expect(manifest().files).not.toContain('lib/base/*.js')
    const config = readFileSync(join(packageRoot, 'tsdown.config.ts'), 'utf8')
    expect(config).not.toContain("'src/base/index.ts'")
  })

  it('keeps the node, seam, and client entries and removed the retired ./workspace barrel', () => {
    const exports = manifest().exports
    expect(exports['./workspace']).toBeUndefined()
    expect(exports['.']?.default).toBe('./lib/index.js')
    expect(exports['./fs']?.default).toBe('./lib/fs.js')
    expect(exports['./subprocess']?.default).toBe('./lib/subprocess.js')
    expect(exports['./client']?.default).toBe('./lib/client.js')
  })

  it('publishes the runtime, MCP bridge, and exec-host bridge entries', () => {
    const exports = manifest().exports
    expect(exports['./runtime']?.default).toBe('./lib/sdk/index.js')
    expect(exports['./mcp-bridge']?.default).toBe('./lib/mcp-bridge/index.js')
    const config = readFileSync(join(packageRoot, 'tsdown.config.ts'), 'utf8')
    expect(config).toContain("'src/sdk/index.ts'")
    expect(config).toContain("'src/mcp-bridge/index.ts'")
    expect(config).toContain("'src/exec-host-bridge/index.ts'")
  })
})
