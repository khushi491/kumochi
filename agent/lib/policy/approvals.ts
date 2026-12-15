import path from "node:path";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { writeAtomicJson, isKilled } from "./kill-switch.ts";
import { appendAudit } from "./audit.ts";

export type ApprovalStatus = "pending" | "approved" | "denied" | "timed_out" | "killed";

export interface ApprovalRequest {
  id: string;
  actionId: string;
  kind: string;
  summary: string;
  details: Record<string, unknown>;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  decidedBy?: string;
}

function dir(stateDir: string) {
  return path.join(stateDir, "approvals");
}
function file(stateDir: string, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid approval id");
  return path.join(dir(stateDir), id + ".json");
}

export async function createApproval(
  stateDir: string,
  input: { actionId: string; kind: string; summary: string; details: Record<string, unknown>; timeoutMs: number },
): Promise<ApprovalRequest> {
  await mkdir(dir(stateDir), { recursive: true, mode: 0o700 });
  const now = Date.now();
  const req: ApprovalRequest = {
    id: randomUUID(),
    actionId: input.actionId,
    kind: input.kind,
    summary: input.summary,
    details: input.details,
    status: "pending",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + input.timeoutMs).toISOString(),
  };
  await writeAtomicJson(file(stateDir, req.id), req);
  await appendAudit(stateDir, {
    event: "confirmation_requested",
    actor: "agent",
    actionId: req.actionId,
    approvalId: req.id,
    kind: req.kind,
    summary: req.summary,
    detail: { expiresAt: req.expiresAt },
  });
  return req;
}

export async function getApproval(stateDir: string, id: string): Promise<ApprovalRequest | undefined> {
  try {
    return JSON.parse(await readFile(file(stateDir, id), "utf8")) as ApprovalRequest;
  } catch {
    return undefined;
  }
}

export async function listApprovals(stateDir: string): Promise<ApprovalRequest[]> {
  let names: string[];
  try {
    names = await readdir(dir(stateDir));
  } catch {
    return [];
  }
  const out: ApprovalRequest[] = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      out.push(JSON.parse(await readFile(path.join(dir(stateDir), n), "utf8")) as ApprovalRequest);
    } catch {
      // skip partial/corrupt
    }
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function listPending(stateDir: string): Promise<ApprovalRequest[]> {
  const now = Date.now();
  return (await listApprovals(stateDir)).filter(
    (a) => a.status === "pending" && Date.parse(a.expiresAt) > now,
  );
}

async function settle(stateDir: string, req: ApprovalRequest, status: ApprovalStatus, by: string) {
  req.status = status;
  req.decidedAt = new Date().toISOString();
  req.decidedBy = by;
  await writeAtomicJson(file(stateDir, req.id), req);
  const event = status === "approved" ? "approved" : status === "timed_out" ? "timed_out" : "denied";
  await appendAudit(stateDir, {
    event,
    actor: by,
    actionId: req.actionId,
    approvalId: req.id,
    kind: req.kind,
    summary: req.summary,
    detail: status === "killed" ? { cause: "kill_switch" } : undefined,
  });
}

/**
 * Records a phone decision. Only a pending, unexpired request can be decided, and
 * nothing can be approved while the kill switch is engaged.
 */
export async function decideApproval(
  stateDir: string,
  id: string,
  decision: "approve" | "deny",
  by: string,
): Promise<{ ok: boolean; request?: ApprovalRequest; reason?: string }> {
  const req = await getApproval(stateDir, id);
  if (!req) return { ok: false, reason: "Unknown approval id" };
  if (req.status !== "pending") return { ok: false, request: req, reason: "Already " + req.status };
  if (Date.parse(req.expiresAt) <= Date.now()) {
    await settle(stateDir, req, "timed_out", "system");
    return { ok: false, request: req, reason: "Expired" };
  }
  if (decision === "approve" && (await isKilled(stateDir))) {
    return { ok: false, request: req, reason: "Kill switch is engaged" };
  }
  await settle(stateDir, req, decision === "approve" ? "approved" : "denied", by);
  return { ok: true, request: req };
}

/** Marks every pending request as killed. Called when the kill switch engages. */
export async function killPendingApprovals(stateDir: string, by: string): Promise<number> {
  let n = 0;
  for (const req of await listApprovals(stateDir)) {
    if (req.status === "pending") {
      await settle(stateDir, req, "killed", by);
      n++;
    }
  }
  return n;
}

export type WaitOutcome = "approved" | "denied" | "timed_out" | "killed";

/** Waits for a decision. Default deny: timeout, kill switch, or abort all end as not approved. */
export async function waitForDecision(
  stateDir: string,
  req: ApprovalRequest,
  opts: { pollIntervalMs: number; signal?: AbortSignal },
): Promise<WaitOutcome> {
  for (;;) {
    if (await isKilled(stateDir)) {
      const cur = await getApproval(stateDir, req.id);
      if (cur && cur.status === "pending") await settle(stateDir, cur, "killed", "kill-switch");
      return "killed";
    }
    const cur = await getApproval(stateDir, req.id);
    if (!cur) return "denied";
    if (cur.status === "approved") return "approved";
    if (cur.status === "denied") return "denied";
    if (cur.status === "killed") return "killed";
    if (cur.status === "timed_out") return "timed_out";
    if (Date.parse(cur.expiresAt) <= Date.now() || opts.signal?.aborted) {
      await settle(stateDir, cur, "timed_out", opts.signal?.aborted ? "cancelled" : "system");
      return "timed_out";
    }
    await new Promise((r) => setTimeout(r, opts.pollIntervalMs));
  }
}
