import path from "node:path";
import { lstat, readlink, realpath } from "node:fs/promises";
import { expandHome } from "./config.ts";

export type PathIntent = "read" | "write" | "delete";

export interface ResolvedTarget {
  /** The path as the caller gave it. */
  requested: string;
  /** Absolute path with "." and ".." collapsed lexically (symlinks NOT yet resolved). */
  lexical: string;
  /** Real path: symlinks resolved, including through the nearest existing ancestor for new paths. */
  real: string;
  exists: boolean;
  /** True when the real path is the workspace root or inside it. */
  insideWorkspace: boolean;
  /** True when the lexical and real locations disagree about being inside the workspace (symlink involvement). */
  symlinkEscape: boolean;
}

export function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

async function existsLstat(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves symlinks even when the final components do not exist yet, and even for
 * dangling symlinks (whose target does not exist). Walks up to the nearest existing
 * entry, resolves it, then re-appends the missing tail.
 */
export async function realpathAllowMissing(input: string, depth = 0): Promise<string> {
  if (depth > 40) throw new Error("Too many levels of symbolic links: " + input);
  let current = path.resolve(input);
  const tail: string[] = [];
  for (;;) {
    let st;
    try {
      st = await lstat(current);
    } catch {
      st = undefined;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        const target = await readlink(current);
        const abs = path.resolve(path.dirname(current), target);
        const realTarget = await realpathAllowMissing(abs, depth + 1);
        return path.join(realTarget, ...tail.reverse());
      }
      const real = await realpath(current);
      return path.join(real, ...tail.reverse());
    }
    const parent = path.dirname(current);
    if (parent === current) return path.join(current, ...tail.reverse());
    tail.push(path.basename(current));
    current = parent;
  }
}

/**
 * Resolves a requested path against the workspace.
 * - Relative paths are relative to the workspace root.
 * - "~" is expanded to the home directory.
 * - For reads, the full path (including a final symlink) is resolved.
 * - For writes and deletes, the parent directory is resolved and the final component is
 *   kept as-is, because writing to or deleting a symlink affects the link itself only
 *   when we refuse to follow it (see fs-ops). A final symlink that points outside still
 *   counts as outside, so it needs confirmation.
 */
export async function resolveTarget(
  workspaceRoot: string,
  requested: string,
  intent: PathIntent,
): Promise<ResolvedTarget> {
  if (typeof requested !== "string" || requested.length === 0) {
    throw new Error("Path must be a non-empty string.");
  }
  if (requested.includes("\0")) throw new Error("Path contains a NUL byte.");

  const expanded = expandHome(requested);
  const lexical = path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : path.resolve(workspaceRoot, expanded);

  let real: string;
  if (intent === "read") {
    real = await realpathAllowMissing(lexical);
  } else {
    const parentReal = await realpathAllowMissing(path.dirname(lexical));
    const base = path.basename(lexical);
    if (base === "" || base === "." || base === "..") {
      real = await realpathAllowMissing(lexical);
    } else {
      real = path.join(parentReal, base);
      // A final symlink: judge it by where it points.
      try {
        const st = await lstat(real);
        if (st.isSymbolicLink()) real = await realpathAllowMissing(real);
      } catch {
        // does not exist yet
      }
    }
  }

  const insideWorkspace = isWithin(workspaceRoot, real);
  const lexicalInside = isWithin(workspaceRoot, lexical);
  return {
    requested,
    lexical,
    real,
    exists: await existsLstat(lexical),
    insideWorkspace,
    symlinkEscape: lexicalInside !== insideWorkspace,
  };
}
