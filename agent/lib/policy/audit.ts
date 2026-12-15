import path from "node:path";
import { appendFile, mkdir, readFile } from "node:fs/promises";

export type AuditEvent =
  | "requested"
  | "auto_allowed"
  | "confirmation_requested"
  | "approved"
  | "denied"
  | "timed_out"
  | "executed"
  | "failed"
  | "blocked_kill_switch"
  | "kill_switch_engaged"
  | "kill_switch_released"
  | "device_paired"
  | "device_auth_failed";

export interface AuditEntry {
  ts: string;
  event: AuditEvent;
  actor: string;
  actionId?: string;
  approvalId?: string;
  kind?: string;
  summary?: string;
  detail?: Record<string, unknown>;
}

export function auditPath(stateDir: string): string {
  return path.join(stateDir, "audit.jsonl");
}

/**
 * Append-only JSONL audit log. Each entry is one line appended with O_APPEND.
 * "Append-only" is enforced by convention only: any process running as the same
 * OS user can still edit the file. See README threat model.
 */
export async function appendAudit(
  stateDir: string,
  entry: Omit<AuditEntry, "ts"> & { ts?: string },
): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const line = JSON.stringify({ ts: entry.ts ?? new Date().toISOString(), ...entry }) + "\n";
  await appendFile(auditPath(stateDir), line, { encoding: "utf8", mode: 0o600 });
}

export async function readAudit(stateDir: string, limit = 200): Promise<AuditEntry[]> {
  let text: string;
  try {
    text = await readFile(auditPath(stateDir), "utf8");
  } catch {
    return [];
  }
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  return lines.slice(-limit).flatMap((l) => {
    try {
      return [JSON.parse(l) as AuditEntry];
    } catch {
      return [];
    }
  });
}
