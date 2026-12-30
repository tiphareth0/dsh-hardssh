# DSH compatibility sets

Each `dsh-*.json` here is one **coherent** set of `@deepseek-ai/*` versions to run
the plugin against. `scripts/compat/apply-set.mjs` applies a set to an ephemeral
checkout (devDependencies + root `pnpm.overrides`), which is exactly what
`.github/workflows/compat.yml` does per matrix leg.

Rules:

- A set is added only with evidence that `pnpm typecheck`, the test suite, the
  build and `npm pack` all pass against it.
- The declared `peerDependencies` range in `packages/dsh-hardssh/package.json`
  must not be wider than the sets that pass.
- `verified-incompatible-*.json` records a set that was tried and failed, so the
  failure is not re-litigated from scratch. It is NOT part of the CI matrix.

## Current state

| Set | Result |
|---|---|
| `dsh-0.4.0-rc.2.json` | ✅ passes — **current and only supported line** (plugin `0.3.0-alpha`; Cordis 4.3, Node 22.19 / 24) |
| `dsh-0.1.5-rc.1.json` | historical only (not in the declared range or CI matrix since `0.3.0-alpha`) |
| `dsh-0.1.5-rc.2.json` | historical only |
| `dsh-0.1.6-alpha.1.json` | historical only |
| `dsh-0.1.6-alpha.2.json` | historical only |
| `verified-incompatible-dsh-0.1.5-alpha.1.json` | ❌ `pnpm typecheck` fails (historical record) |

### Supported range

Since `0.3.0-alpha` the plugin targets the DSH 0.4 line only. The declared peer
range `>=0.4.0-rc.2` matches the passing `dsh-0.4.0-rc.2.json` set; older 0.1.x /
0.2.x sets are kept for history and are **not** claimed by the current package.
Re-checking a set (or changing the range) is a deliberate, evidence-backed change:
run the matrix locally before widening anything.
