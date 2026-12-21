import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** Thrown by `safePath` for a path that leaves its base directory. */
export class PathEscapeError extends Error {
  constructor(base: string, candidate: string) {
    super(`path escapes its base directory: ${JSON.stringify(candidate)} is not inside ${JSON.stringify(base)}`);
    this.name = "PathEscapeError";
  }
}

function inside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * `candidate` (relative to `base`, or absolute) checked to stay inside `base`, after normalising `..`
 * and `.` segments. Symlinks are not followed. Throws `PathEscapeError` on escape or a NUL byte.
 * A relative candidate comes back joined to `base` as given (relative stays relative); an absolute
 * one comes back as it was passed.
 */
export function safePath(base: string, candidate: string): string {
  if (candidate.includes("\0") || base.includes("\0")) {
    throw new PathEscapeError(base, candidate);
  }
  const root = resolve(base);
  if (!inside(root, resolve(root, candidate))) {
    throw new PathEscapeError(base, candidate);
  }
  return isAbsolute(candidate) ? candidate : join(base, candidate);
}

/** `candidate` checked against each of `bases`: the first base that holds it wins; throws when none does. */
export function safePathIn(bases: readonly string[], candidate: string): string {
  for (const base of bases) {
    try {
      return safePath(base, candidate);
    } catch (error) {
      if (!(error instanceof PathEscapeError)) {
        throw error;
      }
    }
  }
  throw new PathEscapeError(bases.join(", "), candidate);
}

/** `path` as given when it lies inside `base` (both relative to the working directory, or absolute); throws `PathEscapeError` otherwise. */
export function assertInside(base: string, path: string): string {
  if (path.includes("\0") || base.includes("\0") || !inside(resolve(base), resolve(path))) {
    throw new PathEscapeError(base, path);
  }
  return path;
}
