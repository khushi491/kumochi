import { homedir } from "node:os";
import path from "node:path";
import { mkdir, realpath } from "node:fs/promises";

/**
 * Runtime configuration for the Kumochi permission layer.
 * All settings come from KUMOCHI_* environment variables.
 */
export interface KumochiConfig {
  /** Absolute, real (symlink-resolved) path of the dedicated workspace folder. */
  workspaceRoot: string;
  /** Absolute path of the private state dir (audit log, approvals, kill switch, pairing token). */
  stateDir: string;
  /** How long a pending confirmation waits before it is denied. */
  approvalTimeoutMs: number;
  /** Hard timeout for an approved shell/install command. */
  commandTimeoutMs: number;
  /** Poll interval used while waiting for a phone decision or kill-switch change. */
  pollIntervalMs: number;
}

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
  return p;
}

function intEnv(value: string | undefined, fallback: number): number {
  const n = value === undefined ? NaN : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Loads config, creates the workspace and state dir if missing, and refuses to run
 * if the state dir sits inside the workspace (otherwise in-workspace writes could
 * tamper with the audit log, approvals, or kill switch).
 */
export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<KumochiConfig> {
  const workspaceWanted = path.resolve(expandHome(env.KUMOCHI_WORKSPACE ?? "~/kumochi-workspace"));
  const stateWanted = path.resolve(expandHome(env.KUMOCHI_STATE_DIR ?? "~/.kumochi"));

  await mkdir(workspaceWanted, { recursive: true, mode: 0o700 });
  await mkdir(stateWanted, { recursive: true, mode: 0o700 });
  const workspaceRoot = await realpath(workspaceWanted);
  const stateDir = await realpath(stateWanted);

  if (isWithin(workspaceRoot, stateDir) || isWithin(stateDir, workspaceRoot)) {
    throw new Error(
      "KUMOCHI_STATE_DIR (" + stateDir + ") and KUMOCHI_WORKSPACE (" + workspaceRoot + ") must not overlap.",
    );
  }

  return {
    workspaceRoot,
    stateDir,
    approvalTimeoutMs: intEnv(env.KUMOCHI_APPROVAL_TIMEOUT_MS, 120_000),
    commandTimeoutMs: intEnv(env.KUMOCHI_COMMAND_TIMEOUT_MS, 300_000),
    pollIntervalMs: intEnv(env.KUMOCHI_POLL_INTERVAL_MS, 250),
  };
}
