/**
 * Compatibility re-exports; the implementation lives in
 * `src/shared/path-utils.ts` (host + browser safe, zero node imports).
 * @module dsh-hardssh/base/anchor-path
 */
export {
  isPathUnder,
  isPathUnderAnchor,
  normalizeAnchorPath,
  normalizeComparisonPath,
  trimTrailingSeparators,
} from '../shared/path-utils.ts'
