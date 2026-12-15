
import { randomUUID } from "node:crypto";
import type { KumochiConfig } from "./config.ts";
import { appendAudit } from "./audit.ts";
import { isKilled } from "./kill-switch.ts";
import { isWithin, resolveTarget, type PathIntent, type ResolvedTarget } from "./paths.ts";
import { createApproval, waitForDecision } from "./approvals.ts";
import { deleteSafe, listDir, readFileSafe, writeFileSafe, type FsResult } from "./fs-ops.ts";
import { runInstall, runShellCommand, validatePackages, type PackageManager } from "./commands.ts";

export type GuardStatus =
  | "executed"
  | "denied"
  | "timed_out"
  | "killed"
  | "failed"
  | "invalid";

export interface GuardResult {
  status: GuardStatus;
  /** True when the action ran only after explicit phone approval. */
  approvedByPhone?: boolean;
  approvalId?: string;
  message?: string;
  result?: unknown;
}

export type FsActionKind = "list" | "read" | "write" | "delete";

export interface FsAction {
  kind: FsActionKind;
  path: string;
  content?: string;
}

export interface ShellAction {
  kind: "shell";
  command: string;
  cwd?: string;
}

export interface InstallAction {
  kind: "install";
  manager: PackageManager;
  packages: string[];
  cwd?: string;
}

export type Action = FsAction | ShellAction | InstallAction;

export interface GuardContext {
  /** Who asked, for the audit log (e.g. "agent", or a session id). */
  actor?: string;
  signal?: AbortSignal;
}

function intentOf(kind: FsActionKind): PathIntent {
  return kind === "write" ? "write" : kind === "delete" ? "delete" : "read";
}

function summarize(action: Action, target?: ResolvedTarget): string {
  switch (action.kind) {
    case "shell":
      return "Run shell command: " + action.command;
    case "install":
      return "Install with " + action.manager + ": " + action.packages.join(", ");
    default:
      return action.kind + " " + (target?.real ?? action.path);
  }
}

/**
 * The single choke point for every PC action the agent can take.
 *
 *  - Kill switch engaged            -> blocked (audited).
 *  - File action inside workspace   -> runs immediately (audited).
 *  - File action outside workspace  -> pending confirmation on the phone.
 *  - Any shell or install command   -> pending confirmation on the phone.
 *  - Protected state dir            -> always denied (audit log, approvals, kill switch).
 *  - No decision before timeout     -> denied.
 */
export async function guardedExecute(
  config: KumochiConfig,
  action: Action,
  ctx: GuardContext = {},
): Promise<GuardResult> {
  const actor = ctx.actor ?? "agent";
  const actionId = randomUUID();
  await appendAudit(config.stateDir, {
    event: "requested",
    actor,
    actionId,
    kind: action.kind,
    summary: summarize(action),
    detail: actionDetail(action),
  });

  if (await isKilled(config.stateDir)) {
    await appendAudit(config.stateDir, { event: "blocked_kill_switch", actor, actionId, kind: action.kind });
    return { status: "killed", message: "Kill switch is engaged. All actions are halted." };
  }

  let target: ResolvedTarget | undefined;
  let needsConfirmation = true;
  let reason = "";

  if (action.kind === "shell" || action.kind === "install") {
    if (action.kind === "install") {
      const err = validatePackages(action.packages);
      if (err) return { status: "invalid", message: err };
    }
    reason = action.kind === "shell" ? "Shell commands always need confirmation." : "Installs always need confirmation.";
  } else {
    try {
      target = await resolveTarget(config.workspaceRoot, action.path, intentOf(action.kind));
    } catch (err) {
      return { status: "invalid", message: err instanceof Error ? err.message : String(err) };
    }
    if (isWithin(config.stateDir, target.real) || isWithin(config.stateDir, target.lexical)) {
      await appendAudit(config.stateDir, {
        event: "denied",
        actor: "policy",
        actionId,
        kind: action.kind,
        summary: summarize(action, target),
        detail: { reason: "protected_state_dir" },
      });
      return { status: "denied", message: "Kumochi's own state directory (audit log, approvals, kill switch) is protected." };
    }
    needsConfirmation = !target.insideWorkspace;
    reason = target.symlinkEscape
      ? "Path resolves through a symlink to outside the workspace."
      : "Path is outside the workspace.";
  }

  let approvalId: string | undefined;
  if (needsConfirmation) {
    const req = await createApproval(config.stateDir, {
      actionId,
      kind: action.kind,
      summary: summarize(action, target),
      details: { ...actionDetail(action), resolvedPath: target?.real, reason },
      timeoutMs: config.approvalTimeoutMs,
    });
    approvalId = req.id;
    const outcome = await waitForDecision(config.stateDir, req, {
      pollIntervalMs: config.pollIntervalMs,
      signal: ctx.signal,
    });
    if (outcome !== "approved") {
      return {
        status: outcome === "killed" ? "killed" : outcome === "timed_out" ? "timed_out" : "denied",
        approvalId,
        message:
          outcome === "timed_out"
            ? "No confirmation from the phone before the timeout; denied by default."
            : outcome === "killed"
              ? "Kill switch engaged; action cancelled."
              : "Denied from the phone.",
      };
    }
  } else {
    await appendAudit(config.stateDir, {
      event: "auto_allowed",
      actor: "policy",
      actionId,
      kind: action.kind,
      summary: summarize(action, target),
    });
  }

  // Re-check right before acting: approval may have raced with the kill switch.
  if (await isKilled(config.stateDir)) {
    await appendAudit(config.stateDir, { event: "blocked_kill_switch", actor, actionId, approvalId, kind: action.kind });
    return { status: "killed", approvalId, message: "Kill switch is engaged. All actions are halted." };
  }

  try {
    const result = await perform(config, action, target, !needsConfirmation, ctx.signal);
    const ok = !(result && typeof result === "object" && (result as { ok?: boolean }).ok === false);
    await appendAudit(config.stateDir, {
      event: ok ? "executed" : "failed",
      actor,
      actionId,
      approvalId,
      kind: action.kind,
      summary: summarize(action, target),
      detail: ok ? { approvedByPhone: needsConfirmation } : { error: (result as { error?: string }).error },
    });
    return { status: ok ? "executed" : "failed", approvedByPhone: needsConfirmation, approvalId, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await appendAudit(config.stateDir, { event: "failed", actor, actionId, approvalId, kind: action.kind, detail: { error: message } });
    return { status: "failed", approvalId, message };
  }
}

function actionDetail(action: Action): Record<string, unknown> {
  switch (action.kind) {
    case "shell":
      return { command: action.command, cwd: action.cwd };
    case "install":
      return { manager: action.manager, packages: action.packages, cwd: action.cwd };
    case "write":
      return { path: action.path, bytes: Buffer.byteLength(action.content ?? "") };
    default:
      return { path: action.path };
  }
}

async function perform(
  config: KumochiConfig,
  action: Action,
  target: ResolvedTarget | undefined,
  insideWorkspace: boolean,
  signal?: AbortSignal,
): Promise<unknown> {
  if (action.kind === "shell" || action.kind === "install") {
    let cwd = config.workspaceRoot;
    if (action.cwd) {
      const t = await resolveTarget(config.workspaceRoot, action.cwd, "read");
      cwd = t.real;
    }
    const opts = {
      cwd,
      timeoutMs: config.commandTimeoutMs,
      stateDir: config.stateDir,
      pollIntervalMs: config.pollIntervalMs,
      signal,
    };
    return action.kind === "shell"
      ? runShellCommand(action.command, opts)
      : runInstall(action.manager, action.packages, opts);
  }
  if (!target) throw new Error("Missing target");
  // Re-resolve just before acting to narrow the time-of-check/time-of-use window.
  const fresh = await resolveTarget(config.workspaceRoot, action.path, intentOf(action.kind));
  if (insideWorkspace && !fresh.insideWorkspace) {
    const r: FsResult = { ok: false, error: "Path moved outside the workspace after the check; refused." };
    return r;
  }
  if (isWithin(config.stateDir, fresh.real)) {
    const r: FsResult = { ok: false, error: "Protected state directory; refused." };
    return r;
  }
  switch (action.kind) {
    case "list":
      return listDir(fresh);
    case "read":
      return readFileSafe(fresh, config.workspaceRoot, insideWorkspace);
    case "write":
      return writeFileSafe(fresh, action.content ?? "", config.workspaceRoot, insideWorkspace);
    case "delete":
      return deleteSafe(fresh, config.workspaceRoot, insideWorkspace);
  }
}

