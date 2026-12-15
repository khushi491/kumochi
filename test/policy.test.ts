import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, stat } from "node:fs/promises";
import { loadConfig, type KumochiConfig } from "../agent/lib/policy/config.ts";
import { guardedExecute } from "../agent/lib/policy/guard.ts";
import { readAudit } from "../agent/lib/policy/audit.ts";
import { decideApproval, listPending } from "../agent/lib/policy/approvals.ts";
import { engageKillSwitch, releaseKillSwitch } from "../agent/lib/policy/kill-switch.ts";
import { resolveTarget } from "../agent/lib/policy/paths.ts";

let base: string;
let outside: string;
let config: KumochiConfig;

async function exists(p: string) {
  try { await stat(p); return true; } catch { return false; }
}

async function waitForPending(n = 1) {
  for (let i = 0; i < 200; i++) {
    const p = await listPending(config.stateDir);
    if (p.length >= n) return p;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("no pending approval appeared");
}

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "kumochi-test-"));
  outside = path.join(base, "outside");
  await mkdir(outside);
  config = await loadConfig({
    KUMOCHI_WORKSPACE: path.join(base, "workspace"),
    KUMOCHI_STATE_DIR: path.join(base, "state"),
    KUMOCHI_APPROVAL_TIMEOUT_MS: "400",
    KUMOCHI_POLL_INTERVAL_MS: "20",
    KUMOCHI_COMMAND_TIMEOUT_MS: "10000",
  });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

test("write/read/list/delete inside workspace run without confirmation", async () => {
  const w = await guardedExecute(config, { kind: "write", path: "notes/a.txt", content: "hello" });
  assert.equal(w.status, "executed");
  const r = await guardedExecute(config, { kind: "read", path: "notes/a.txt" });
  assert.equal(r.status, "executed");
  assert.equal((r.result as { content: string }).content, "hello");
  const l = await guardedExecute(config, { kind: "list", path: "notes" });
  assert.equal(l.status, "executed");
  const d = await guardedExecute(config, { kind: "delete", path: "notes/a.txt" });
  assert.equal(d.status, "executed");
  assert.equal(await exists(path.join(config.workspaceRoot, "notes/a.txt")), false);
  assert.equal((await listPending(config.stateDir)).length, 0);
});

test("path traversal outside workspace requires confirmation and is denied on timeout", async () => {
  const target = path.join(outside, "secret.txt");
  await writeFile(target, "secret");
  const res = await guardedExecute(config, { kind: "read", path: "../outside/secret.txt" });
  assert.equal(res.status, "timed_out");
  const events = (await readAudit(config.stateDir)).map((e) => e.event);
  assert.ok(events.includes("confirmation_requested"));
  assert.ok(events.includes("timed_out"));
});

test("absolute path outside workspace: write does not happen when denied", async () => {
  const target = path.join(outside, "new.txt");
  const p = guardedExecute(config, { kind: "write", path: target, content: "x" });
  const [req] = await waitForPending();
  assert.equal(req.kind, "write");
  await decideApproval(config.stateDir, req.id, "deny", "test-phone");
  const res = await p;
  assert.equal(res.status, "denied");
  assert.equal(await exists(target), false);
});

test("outside write executes only after phone approval", async () => {
  const target = path.join(outside, "approved.txt");
  const p = guardedExecute(config, { kind: "write", path: target, content: "ok" });
  const [req] = await waitForPending();
  assert.equal(await exists(target), false);
  const d = await decideApproval(config.stateDir, req.id, "approve", "test-phone");
  assert.equal(d.ok, true);
  const res = await p;
  assert.equal(res.status, "executed");
  assert.equal(res.approvedByPhone, true);
  assert.equal(await readFile(target, "utf8"), "ok");
  const events = (await readAudit(config.stateDir)).map((e) => e.event);
  for (const e of ["requested", "confirmation_requested", "approved", "executed"]) assert.ok((events as string[]).includes(e), e);
});

test("symlink inside workspace pointing outside is treated as outside", async () => {
  await writeFile(path.join(outside, "leak.txt"), "leak");
  await symlink(outside, path.join(config.workspaceRoot, "escape"));
  const t = await resolveTarget(config.workspaceRoot, "escape/leak.txt", "read");
  assert.equal(t.insideWorkspace, false);
  assert.equal(t.symlinkEscape, true);
  const res = await guardedExecute(config, { kind: "read", path: "escape/leak.txt" });
  assert.equal(res.status, "timed_out");
});

test("write through a symlinked directory cannot land outside without approval", async () => {
  await symlink(outside, path.join(config.workspaceRoot, "outdir"));
  const res = await guardedExecute(config, { kind: "write", path: "outdir/new/file.txt", content: "x" });
  assert.equal(res.status, "timed_out");
  assert.equal(await exists(path.join(outside, "new/file.txt")), false);
});

test("deleting a symlink inside the workspace removes the link, not the target", async () => {
  await writeFile(path.join(outside, "keep.txt"), "keep");
  await symlink(path.join(outside, "keep.txt"), path.join(config.workspaceRoot, "link.txt"));
  // The link resolves outside, so policy asks; approve it and check the target survives.
  const p = guardedExecute(config, { kind: "delete", path: "link.txt" });
  const [req] = await waitForPending();
  await decideApproval(config.stateDir, req.id, "approve", "test-phone");
  const res = await p;
  assert.equal(res.status, "executed");
  assert.equal(await exists(path.join(outside, "keep.txt")), true);
  assert.equal(await exists(path.join(config.workspaceRoot, "link.txt")), false);
});

test("prefix trick: sibling dir sharing workspace name prefix is outside", async () => {
  const sibling = config.workspaceRoot + "-evil";
  await mkdir(sibling);
  const t = await resolveTarget(config.workspaceRoot, path.join(sibling, "f.txt"), "write");
  assert.equal(t.insideWorkspace, false);
});

test("shell commands always need confirmation, even inside the workspace", async () => {
  const marker = path.join(config.workspaceRoot, "marker.txt");
  const res = await guardedExecute(config, { kind: "shell", command: "touch marker.txt" });
  assert.equal(res.status, "timed_out");
  assert.equal(await exists(marker), false);
});

test("approved shell command runs", async () => {
  const p = guardedExecute(config, { kind: "shell", command: "echo kumochi-ok" });
  const [req] = await waitForPending();
  await decideApproval(config.stateDir, req.id, "approve", "test-phone");
  const res = await p;
  assert.equal(res.status, "executed");
  assert.match((res.result as { stdout: string }).stdout, /kumochi-ok/);
});

test("install with invalid package names is rejected before asking", async () => {
  const res = await guardedExecute(config, { kind: "install", manager: "npm", packages: ["ok; rm -rf /"] });
  assert.equal(res.status, "invalid");
});

test("kill switch blocks new actions and cancels pending confirmations", async () => {
  const target = path.join(outside, "killed.txt");
  const p = guardedExecute(config, { kind: "write", path: target, content: "x" });
  const [req] = await waitForPending();
  await engageKillSwitch(config.stateDir, "test-phone");
  const res = await p;
  assert.equal(res.status, "killed");
  const late = await decideApproval(config.stateDir, req.id, "approve", "test-phone");
  assert.equal(late.ok, false);
  assert.equal(await exists(target), false);

  const inside = await guardedExecute(config, { kind: "write", path: "inside.txt", content: "x" });
  assert.equal(inside.status, "killed");

  await releaseKillSwitch(config.stateDir, "test-phone");
  const again = await guardedExecute(config, { kind: "write", path: "inside.txt", content: "x" });
  assert.equal(again.status, "executed");
  const events = (await readAudit(config.stateDir)).map((e) => e.event);
  assert.ok(events.includes("kill_switch_engaged"));
  assert.ok(events.includes("blocked_kill_switch"));
});

test("kill switch stops a running approved command", async () => {
  config.approvalTimeoutMs = 5000;
  const p = guardedExecute(config, { kind: "shell", command: "sleep 20" });
  const [req] = await waitForPending();
  await decideApproval(config.stateDir, req.id, "approve", "test-phone");
  await new Promise((r) => setTimeout(r, 300));
  await engageKillSwitch(config.stateDir, "test-phone");
  const started = Date.now();
  const res = await p;
  assert.ok(Date.now() - started < 5000, "command should stop quickly");
  assert.equal((res.result as { stoppedBy?: string }).stoppedBy, "kill_switch");
});

test("agent cannot read or modify Kumochi's own state dir", async () => {
  await guardedExecute(config, { kind: "write", path: "x.txt", content: "x" });
  const r = await guardedExecute(config, { kind: "read", path: path.join(config.stateDir, "audit.jsonl") });
  assert.equal(r.status, "denied");
  const d = await guardedExecute(config, { kind: "delete", path: path.join(config.stateDir, "audit.jsonl") });
  assert.equal(d.status, "denied");
  assert.equal(await exists(path.join(config.stateDir, "audit.jsonl")), true);
});

test("state dir may not overlap the workspace", async () => {
  await assert.rejects(
    loadConfig({ KUMOCHI_WORKSPACE: path.join(base, "ws2"), KUMOCHI_STATE_DIR: path.join(base, "ws2", "state") }),
    /must not overlap/,
  );
});

test("audit log is JSONL with one parseable object per line", async () => {
  await guardedExecute(config, { kind: "list", path: "." });
  const text = await readFile(path.join(config.stateDir, "audit.jsonl"), "utf8");
  const lines = text.trim().split("\n");
  assert.ok(lines.length >= 2);
  for (const l of lines) assert.equal(typeof JSON.parse(l).event, "string");
});
