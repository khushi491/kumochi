import path from "node:path";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, rm } from "node:fs/promises";
import { isWithin, realpathAllowMissing, type ResolvedTarget } from "./paths.ts";

const MAX_READ_BYTES = 512 * 1024;

export interface FsResult {
  ok: boolean;
  [key: string]: unknown;
}

/** Real path of an open file descriptor (Linux). Used to re-check after open for symlink races. */
async function procFdPath(fd: number): Promise<string | undefined> {
  try {
    return await readlink("/proc/self/fd/" + fd);
  } catch {
    return undefined;
  }
}

export async function listDir(t: ResolvedTarget): Promise<FsResult> {
  const entries = await readdir(t.real, { withFileTypes: true });
  return {
    ok: true,
    path: t.real,
    entries: entries.slice(0, 1000).map((e) => ({
      name: e.name,
      type: e.isDirectory() ? "dir" : e.isSymbolicLink() ? "symlink" : e.isFile() ? "file" : "other",
    })),
    truncated: entries.length > 1000,
  };
}

export async function readFileSafe(
  t: ResolvedTarget,
  workspaceRoot: string,
  mustStayInside: boolean,
): Promise<FsResult> {
  // Reads follow symlinks, but the policy already classified the fully resolved target.
  const fh = await open(t.real, constants.O_RDONLY);
  try {
    if (mustStayInside) {
      const actual = await procFdPath(fh.fd);
      if (actual && !isWithin(workspaceRoot, actual)) {
        return { ok: false, error: "Path changed after check (possible symlink race); refused." };
      }
    }
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, error: "Not a regular file." };
    const len = Math.min(st.size, MAX_READ_BYTES);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 0);
    return { ok: true, path: t.real, size: st.size, truncated: st.size > len, content: buf.toString("utf8") };
  } finally {
    await fh.close();
  }
}

export async function writeFileSafe(
  t: ResolvedTarget,
  content: string,
  workspaceRoot: string,
  mustStayInside: boolean,
): Promise<FsResult> {
  await mkdir(path.dirname(t.real), { recursive: true });
  if (mustStayInside) {
    const parentReal = await realpathAllowMissing(path.dirname(t.real));
    if (!isWithin(workspaceRoot, parentReal)) {
      return { ok: false, error: "Parent directory resolved outside the workspace; refused." };
    }
  }
  // Never write through a final symlink: O_NOFOLLOW makes open fail if the name is a symlink.
  const fh = await open(
    t.real,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    if (mustStayInside) {
      const actual = await procFdPath(fh.fd);
      if (actual && !isWithin(workspaceRoot, actual)) {
        return { ok: false, error: "Path changed after check (possible symlink race); refused." };
      }
    }
    await fh.writeFile(content, "utf8");
  } finally {
    await fh.close();
  }
  return { ok: true, path: t.real, bytes: Buffer.byteLength(content) };
}

export async function deleteSafe(
  t: ResolvedTarget,
  workspaceRoot: string,
  mustStayInside: boolean,
): Promise<FsResult> {
  // Deletion acts on the named entry. If the entry itself is a symlink, remove the link, not its target.
  const entryPath = path.join(await realpathAllowMissing(path.dirname(t.lexical)), path.basename(t.lexical));
  if (mustStayInside) {
    if (path.resolve(entryPath) === path.resolve(workspaceRoot)) {
      return { ok: false, error: "Refusing to delete the workspace root itself." };
    }
    if (!isWithin(workspaceRoot, entryPath)) {
      return { ok: false, error: "Parent directory resolved outside the workspace; refused." };
    }
  }
  let st;
  try {
    st = await lstat(entryPath);
  } catch {
    return { ok: false, error: "Path does not exist." };
  }
  // rm does not follow symlinks inside the tree; a symlink is removed as a link.
  await rm(entryPath, { recursive: true, force: false });
  return {
    ok: true,
    path: entryPath,
    deleted: st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : "file",
  };
}
