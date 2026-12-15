import http from "node:http";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import nodeAdapter from "crossws/adapters/node";
import type { Peer } from "crossws";
import { loadConfig, type KumochiConfig } from "../agent/lib/policy/config.ts";
import { readAudit, appendAudit } from "../agent/lib/policy/audit.ts";
import { decideApproval, killPendingApprovals, listPending } from "../agent/lib/policy/approvals.ts";
import { engageKillSwitch, readKillSwitch, releaseKillSwitch } from "../agent/lib/policy/kill-switch.ts";
import { AuthLimiter, loadOrCreatePairingToken, tokenMatches } from "./pairing.ts";
import { EveLink, toDeviceMessage } from "./eve-link.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const PROTOCOL_VERSION = 1;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

interface DeviceState {
  authed: boolean;
  device: string;
  ip: string;
}

export interface BridgeOptions {
  config: KumochiConfig;
  token: string;
  eveUrl: string;
  host: string;
  port: number;
}

export async function startBridge(opts: BridgeOptions) {
  const { config } = opts;
  const eve = new EveLink(opts.eveUrl);
  const limiter = new AuthLimiter();
  const peers = new Map<Peer, DeviceState>();

  const ws = nodeAdapter({
    hooks: {
      open(peer) {
        const ip = String(peer.request?.headers.get("x-forwarded-for") ?? "");
        peers.set(peer, { authed: false, device: "unknown", ip });
        send(peer, { type: "hello", protocol: PROTOCOL_VERSION, auth: "required" });
        // Close unauthenticated sockets after 10 s.
        setTimeout(() => {
          const s = peers.get(peer);
          if (s && !s.authed) peer.close(4401, "auth timeout");
        }, 10_000).unref();
      },
      async message(peer, message) {
        const state = peers.get(peer);
        if (!state) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(message.text()) as Record<string, unknown>;
        } catch {
          return send(peer, { type: "error", error: "invalid_json" });
        }
        if (!state.authed) {
          if (msg.type !== "auth") return send(peer, { type: "error", error: "auth_required" });
          const ip = state.ip || peer.id;
          if (limiter.blocked(ip)) {
            send(peer, { type: "auth_failed", error: "too_many_attempts" });
            return peer.close(4429, "too many attempts");
          }
          if (!tokenMatches(opts.token, msg.token)) {
            limiter.fail(ip);
            await appendAudit(config.stateDir, { event: "device_auth_failed", actor: "device:" + ip });
            send(peer, { type: "auth_failed" });
            return peer.close(4401, "bad token");
          }
          limiter.succeed(ip);
          state.authed = true;
          state.device = typeof msg.device === "string" ? msg.device.slice(0, 40) : "phone";
          await appendAudit(config.stateDir, { event: "device_paired", actor: "device:" + state.device });
          send(peer, { type: "auth_ok", protocol: PROTOCOL_VERSION });
          return sendSnapshot(peer);
        }
        await handleAuthed(peer, state, msg);
      },
      close(peer) {
        peers.delete(peer);
      },
    },
  });

  function send(peer: Peer, payload: Record<string, unknown>) {
    try {
      peer.send(JSON.stringify({ v: PROTOCOL_VERSION, ...payload }));
    } catch {
      // peer gone
    }
  }

  function broadcast(payload: Record<string, unknown>) {
    for (const [peer, s] of peers) if (s.authed) send(peer, payload);
  }

  async function snapshot() {
    return {
      type: "snapshot",
      killSwitch: await readKillSwitch(config.stateDir),
      pending: await listPending(config.stateDir),
      eve: { reachable: await eve.healthy(), sessionId: eve.currentSessionId ?? null },
      workspace: path.basename(config.workspaceRoot),
    };
  }

  async function sendSnapshot(peer: Peer) {
    send(peer, await snapshot());
  }

  async function handleAuthed(peer: Peer, state: DeviceState, msg: Record<string, unknown>) {
    const actor = "device:" + state.device;
    switch (msg.type) {
      case "user_text": {
        const text = typeof msg.text === "string" ? msg.text.trim() : "";
        if (!text) return send(peer, { type: "error", error: "empty_text" });
        if ((await readKillSwitch(config.stateDir)).engaged) {
          return send(peer, { type: "error", error: "kill_switch_engaged" });
        }
        broadcast({ type: "user_text", text, from: state.device });
        try {
          await eve.sendText(text);
        } catch (err) {
          send(peer, { type: "error", error: "eve_unreachable", detail: String(err) });
        }
        return;
      }
      case "approval_decision": {
        const id = typeof msg.id === "string" ? msg.id : "";
        const decision = msg.decision === "approve" ? "approve" : msg.decision === "deny" ? "deny" : undefined;
        if (!decision) return send(peer, { type: "error", error: "bad_decision" });
        let result;
        try {
          result = await decideApproval(config.stateDir, id, decision, actor);
        } catch (err) {
          result = { ok: false, reason: String(err) };
        }
        send(peer, { type: "approval_result", id, ok: result.ok, reason: result.reason });
        return broadcastPending();
      }
      case "kill_switch": {
        if (msg.engage === false) {
          await releaseKillSwitch(config.stateDir, actor);
        } else {
          await engageKillSwitch(config.stateDir, actor, "phone button");
          await killPendingApprovals(config.stateDir, actor);
          await eve.cancel();
        }
        return broadcast(await snapshot());
      }
      case "get_state":
        return sendSnapshot(peer);
      case "get_audit": {
        return send(peer, { type: "audit", entries: await readAudit(config.stateDir, 100) });
      }
      case "eve_answer": {
        // Answers to eve-native interactions (questions). Kumochi's own approvals use approval_decision.
        if (typeof msg.interactionId === "string" && typeof msg.optionId === "string") {
          await eve.answer(msg.interactionId, msg.optionId);
        }
        return;
      }
      case "ping":
        return send(peer, { type: "pong" });
      default:
        return send(peer, { type: "error", error: "unknown_type" });
    }
  }

  async function broadcastPending() {
    broadcast({ type: "pending", pending: await listPending(config.stateDir) });
  }

  eve.onEvent((ev) => {
    const m = toDeviceMessage(ev);
    if (m) broadcast(m);
  });

  // Watch shared state files by polling, and push changes to devices.
  let lastPending = "";
  let lastKill = "";
  const watcher = setInterval(() => {
    void (async () => {
      const pending = JSON.stringify(await listPending(config.stateDir));
      if (pending !== lastPending) {
        lastPending = pending;
        broadcast({ type: "pending", pending: JSON.parse(pending) });
      }
      const kill = JSON.stringify(await readKillSwitch(config.stateDir));
      if (kill !== lastKill) {
        lastKill = kill;
        broadcast({ type: "kill_switch", state: JSON.parse(kill) });
      }
    })();
  }, Math.max(250, config.pollIntervalMs));
  watcher.unref();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/") rel = "/index.html";
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403);
      return res.end("forbidden");
    }
    try {
      const st = await stat(file);
      if (!st.isFile()) throw new Error("not a file");
      const body = await readFile(file);
      res.writeHead(200, {
        "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    void ws.handleUpgrade(req, socket as Duplex, head);
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host, resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port;

  return {
    port,
    broadcast,
    close: async () => {
      clearInterval(watcher);
      ws.closeAll?.(1001, "shutdown");
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function main() {
  // Load .env if present (Node 24 supports process.loadEnvFile).
  try {
    (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(path.resolve(".env"));
  } catch {
    // no .env
  }
  const config = await loadConfig();
  const token = await loadOrCreatePairingToken(config.stateDir, process.env.KUMOCHI_ROTATE_TOKEN === "true");
  const host = process.env.KUMOCHI_BRIDGE_HOST ?? "0.0.0.0";
  const port = Number(process.env.KUMOCHI_BRIDGE_PORT ?? 8787);
  const eveUrl = process.env.KUMOCHI_EVE_URL ?? "http://127.0.0.1:2000";
  const bridge = await startBridge({ config, token, eveUrl, host, port });
  console.log("Kumochi phone bridge listening on http://" + host + ":" + bridge.port);
  console.log("Workspace: " + config.workspaceRoot);
  console.log("State dir: " + config.stateDir);
  console.log("Pairing token (enter on the phone once): " + token);
  console.log("eve agent expected at " + eveUrl);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
