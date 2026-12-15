import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { loadConfig, type KumochiConfig } from "../agent/lib/policy/config.ts";
import { startBridge } from "../bridge/server.ts";
import { loadOrCreatePairingToken, tokenMatches } from "../bridge/pairing.ts";
import { guardedExecute } from "../agent/lib/policy/guard.ts";
import { readKillSwitch } from "../agent/lib/policy/kill-switch.ts";

let base: string;
let config: KumochiConfig;
let bridge: Awaited<ReturnType<typeof startBridge>>;
let token: string;
const outsideFile = () => path.join(base, "outside", "phone.txt");

type Msg = Record<string, any>;

function client() {
  const ws = new WebSocket("ws://127.0.0.1:" + bridge.port + "/ws");
  const inbox: Msg[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (e) => {
    inbox.push(JSON.parse(String(e.data)));
    waiters.splice(0).forEach((w) => w());
  });
  const opened = new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res());
    ws.addEventListener("error", () => rej(new Error("ws error")));
  });
  return {
    ws,
    opened,
    send: (m: Msg) => ws.send(JSON.stringify(m)),
    async next(pred: (m: Msg) => boolean, timeoutMs = 3000): Promise<Msg> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const i = inbox.findIndex(pred);
        if (i >= 0) return inbox.splice(i, 1)[0];
        if (Date.now() > deadline) throw new Error("timeout waiting for message; got " + JSON.stringify(inbox));
        await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 50); });
      }
    },
  };
}

before(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "kumochi-bridge-"));
  config = await loadConfig({
    KUMOCHI_WORKSPACE: path.join(base, "workspace"),
    KUMOCHI_STATE_DIR: path.join(base, "state"),
    KUMOCHI_APPROVAL_TIMEOUT_MS: "5000",
    KUMOCHI_POLL_INTERVAL_MS: "30",
  });
  token = await loadOrCreatePairingToken(config.stateDir);
  bridge = await startBridge({ config, token, eveUrl: "http://127.0.0.1:9", host: "127.0.0.1", port: 0 });
});

after(async () => {
  await bridge.close();
  await rm(base, { recursive: true, force: true });
});

test("pairing token is random, persisted with mode 0600, and compared safely", async () => {
  assert.ok(token.length >= 20);
  assert.equal(await loadOrCreatePairingToken(config.stateDir), token);
  const st = await stat(path.join(config.stateDir, "pairing-token"));
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(tokenMatches(token, token), true);
  assert.equal(tokenMatches(token, token + "x"), false);
  assert.equal(tokenMatches(token, undefined), false);
});

test("serves the PWA", async () => {
  const res = await fetch("http://127.0.0.1:" + bridge.port + "/");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Kumochi/);
  const trav = await fetch("http://127.0.0.1:" + bridge.port + "/..%2f..%2fpackage.json");
  assert.notEqual(trav.status, 200);
});

test("wrong token is rejected; unauthenticated messages are ignored", async () => {
  const c = client();
  await c.opened;
  await c.next((m) => m.type === "hello");
  c.send({ type: "kill_switch", engage: true });
  await c.next((m) => m.type === "error" && m.error === "auth_required");
  c.send({ type: "auth", token: "wrong-token", device: "attacker" });
  await c.next((m) => m.type === "auth_failed");
  assert.equal((await readKillSwitch(config.stateDir)).engaged, false);
});

test("paired phone sees pending approval and can approve it", async () => {
  const c = client();
  await c.opened;
  c.send({ type: "auth", token, device: "phone-test" });
  await c.next((m) => m.type === "auth_ok");

  const action = guardedExecute(config, { kind: "write", path: outsideFile(), content: "from phone" });
  const pendingMsg = await c.next((m) => m.type === "pending" && m.pending.length > 0);
  const req = pendingMsg.pending[0];
  assert.equal(req.kind, "write");
  c.send({ type: "approval_decision", id: req.id, decision: "approve" });
  const r = await c.next((m) => m.type === "approval_result");
  assert.equal(r.ok, true);
  const res = await action;
  assert.equal(res.status, "executed");
  c.ws.close();
});

test("kill switch from phone halts actions; release restores them", async () => {
  const c = client();
  await c.opened;
  c.send({ type: "auth", token, device: "phone-test" });
  await c.next((m) => m.type === "auth_ok");
  c.send({ type: "kill_switch", engage: true });
  await c.next((m) => m.type === "snapshot" && m.killSwitch.engaged === true);
  const blocked = await guardedExecute(config, { kind: "write", path: "a.txt", content: "x" });
  assert.equal(blocked.status, "killed");
  c.send({ type: "kill_switch", engage: false });
  await c.next((m) => m.type === "snapshot" && m.killSwitch.engaged === false);
  const ok = await guardedExecute(config, { kind: "write", path: "a.txt", content: "x" });
  assert.equal(ok.status, "executed");
  c.send({ type: "get_audit" });
  const audit = await c.next((m) => m.type === "audit");
  assert.ok(audit.entries.some((e: Msg) => e.event === "kill_switch_engaged"));
  c.ws.close();
});
