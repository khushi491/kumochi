import path from "node:path";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { appendAudit } from "./audit.ts";

export interface KillSwitchState {
  engaged: boolean;
  since?: string;
  by?: string;
  reason?: string;
}

export function killSwitchPath(stateDir: string): string {
  return path.join(stateDir, "kill-switch.json");
}

/** The kill switch is a file flag, so it works across the agent and bridge processes and survives restarts. */
export async function readKillSwitch(stateDir: string): Promise<KillSwitchState> {
  try {
    const raw = await readFile(killSwitchPath(stateDir), "utf8");
    const parsed = JSON.parse(raw) as KillSwitchState;
    return { ...parsed, engaged: parsed.engaged === true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { engaged: false };
    // Unreadable or corrupt flag: fail closed.
    return { engaged: true, reason: "kill-switch file unreadable; failing closed" };
  }
}

export async function isKilled(stateDir: string): Promise<boolean> {
  return (await readKillSwitch(stateDir)).engaged;
}

async function writeAtomic(file: string, data: string): Promise<void> {
  const tmp = file + "." + randomUUID() + ".tmp";
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, file);
}

export async function engageKillSwitch(stateDir: string, by: string, reason?: string): Promise<KillSwitchState> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const state: KillSwitchState = { engaged: true, since: new Date().toISOString(), by, reason };
  await writeAtomic(killSwitchPath(stateDir), JSON.stringify(state, null, 2));
  await appendAudit(stateDir, { event: "kill_switch_engaged", actor: by, detail: { reason } });
  return state;
}

/** Releasing the kill switch is only allowed from an authenticated phone (enforced by the bridge). */
export async function releaseKillSwitch(stateDir: string, by: string): Promise<KillSwitchState> {
  await rm(killSwitchPath(stateDir), { force: true });
  await appendAudit(stateDir, { event: "kill_switch_released", actor: by });
  return { engaged: false };
}

export async function writeAtomicJson(file: string, value: unknown): Promise<void> {
  await writeAtomic(file, JSON.stringify(value, null, 2));
}
