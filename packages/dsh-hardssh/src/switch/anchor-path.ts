/**
 * Anchor↔remote-root path aliasing, shared by both switching seams.
 *
 * A bound session's cwd, and any path the model copies out of it, is the
 * workspace's LOCAL anchor directory — which exists only on this machine. The
 * remote backends must therefore never see it: they are handed the workspace's
 * remote root instead. Keeping the mapping in one place is what makes the fs
 * seam and the subprocess seam agree.
 *
 * @module dsh-hardssh/switch/anchor-path
 */

/** Compatibility re-export; implementation lives in `src/shared/path-utils.ts`. */
export {
  reverseTranslateAnchorPath,
  translateAnchorPath,
} from '../shared/path-utils.ts'
