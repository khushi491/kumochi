import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, writeFile, chmod } from "node:fs/promises";

export function pairingTokenPath(stateDir: string): string {
  return path.join(stateDir, "pairing-token");
}

/** Loads the LAN pairing token, creating a random one (mode 0600) on first start. */
export async function loadOrCreatePairingToken(stateDir: string, rotate = false): Promise<string> {
  const file = pairingTokenPath(stateDir);
  if (!rotate) {
    try {
      const t = (await readFile(file, "utf8")).trim();
      if (t.length >= 16) return t;
    } catch {
      // create below
    }
  }
  const token = randomBytes(18).toString("base64url");
  await writeFile(file, token + "\n", { mode: 0o600 });
  await chmod(file, 0o600);
  return token;
}

export function tokenMatches(expected: string, given: unknown): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Simple per-IP failure limiter for pairing attempts. */
export class AuthLimiter {
  private failures = new Map<string, { count: number; until: number }>();
  private readonly max: number;
  private readonly windowMs: number;
  constructor(max = 5, windowMs = 60_000) {
    this.max = max;
    this.windowMs = windowMs;
  }
  blocked(ip: string): boolean {
    const f = this.failures.get(ip);
    return !!f && f.count >= this.max && f.until > Date.now();
  }
  fail(ip: string): void {
    const now = Date.now();
    const f = this.failures.get(ip);
    if (!f || f.until <= now) this.failures.set(ip, { count: 1, until: now + this.windowMs });
    else f.count++;
  }
  succeed(ip: string): void {
    this.failures.delete(ip);
  }
}
