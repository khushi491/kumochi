# Kumochi design

Kumochi is an always-on voice companion. An [eve](https://eve.dev) agent (TypeScript, filesystem-first,
durable sessions) runs on the owner's PC. A phone app is the voice-and-screen interface. Later a small
ESP32 desk robot may take the phone's place as the microphone and speaker.

## Architecture

```text
  Phone PWA  ── WebSocket (pairing token) ──┐
  (mic, speaker, screen,                   │
   approve/deny, kill switch)              ▼
                                   ┌───────────────────┐        HTTP session API        ┌──────────────────┐
  Future ESP32 robot ── same ─────▶│  Kumochi bridge   │ ─────────────────────────────▶ │  eve agent (PC)  │
  WebSocket protocol               │  (PWA + WS server)│ ◀───── NDJSON event stream ──── │  loopback only   │
                                   └─────────┬─────────┘                                └────────┬─────────┘
                                             │ reads/writes                                      │ tool calls
                                             ▼                                                   ▼
                                   ┌──────────────────────────────────────────────────────────────────────┐
                                   │ state dir ~/.kumochi : approvals/ · audit.jsonl · kill-switch.json · │
                                   │ pairing-token                                                        │
                                   └──────────────────────────────────────────────────────────────────────┘
                                             ▲ checked before every action
                                   ┌─────────┴─────────┐
                                   │ permission layer  │── allowed ──▶ workspace folder ~/kumochi-workspace
                                   │ (agent/lib/policy)│
                                   └───────────────────┘
```

- **eve agent** (`agent/`): instructions, pluggable model (`agent/lib/model.ts`, local Ollama by default),
  and guarded tools (`list_files`, `read_file`, `write_file`, `delete_path`, `run_command`, `install_packages`).
  eve's built-in `bash`, file, web, and subagent tools are disabled so nothing bypasses the permission layer.
- **Bridge** (`bridge/`): serves the PWA on the LAN and runs the WebSocket endpoint. It forwards utterances to
  eve with `eve/client`, relays replies back, and is the only path for phone decisions.
- **Speech**: the prototype uses the free browser Web Speech API (recognition + `speechSynthesis`).
- **Devices**: the wire protocol is documented in `docs/DEVICE_PROTOCOL.md` so an ESP32 can reuse it.

The agent and the bridge are separate processes. They share state through files in the state dir, which
keeps decisions durable across restarts and avoids coupling the bridge to eve internals.

## Permission model

| Action | Decision |
| --- | --- |
| List/read/write/delete inside the workspace | Allowed immediately, audited |
| Any file action outside the workspace | Pending confirmation on the phone |
| Any shell command or package install | Pending confirmation on the phone |
| Anything touching Kumochi's state dir | Always denied |
| Kill switch engaged | Everything blocked |

- **Real paths.** Paths are resolved with symlinks followed (including dangling links and not-yet-existing
  tails), so `../` traversal, prefix tricks, and symlinks inside the workspace that point outside all count as
  "outside". Writes never follow a final symlink (`O_NOFOLLOW`), and on Linux the opened file descriptor's real
  path is re-checked to narrow symlink races. Deleting a symlink removes the link, not its target.
- **Confirm before act.** An out-of-scope action creates a pending request file. The tool waits until the
  phone approves or denies it. If nobody answers before the timeout (default 120 s), it is **denied**.
- **Audit log.** `audit.jsonl` gets one line per requested, auto-allowed, confirmation-requested, approved,
  denied, timed-out, executed, failed, or kill-switch event.
- **Kill switch.** A file flag (`npm run kill`, or the phone button). While engaged, new actions are refused,
  pending confirmations are cancelled, approvals are refused, and running approved commands are killed
  (their process group). The bridge also cancels the active eve turn.

## Repo scaffold plan

1. ✅ eve scaffold, guarded tools, permission layer with unit tests.
2. ✅ Bridge + PWA with pairing token, approvals, kill switch, audit view.
3. ⏭ Run end to end with a local model (Ollama) on the PC; verify tool calls go through the guard.
4. ⏭ HTTPS on the LAN (self-signed or local CA) so phone browsers allow microphone and speech recognition.
5. ⏭ Push-to-talk or wake word, and better speech engines if the browser APIs fall short.
6. ⏭ ESP32 firmware speaking the device protocol, streaming audio to the PC for local STT/TTS.

## Honest risks

- The permission layer is enforced in the tool code, not by the operating system. An approved shell command
  runs as the owner's user and can do anything that user can. Real isolation needs a separate OS user,
  container, or OS sandbox.
- Approvals are only as good as the phone's security: whoever holds an unlocked, paired phone can approve.
- See the README threat model for always-on mic, LAN exposure, confirmation fatigue, and prompt injection.

## Public repo hygiene

- No secrets, tokens, keys, certificates, personal data, or private paths in tracked files or git history.
  Use placeholders such as `<pairing-token>` and `~/kumochi-workspace`.
- Configuration lives in an untracked `.env`; `.env.example` is committed with safe defaults.
- `.gitignore` excludes `node_modules`, `.env*` (except `.env.example`), the state dir, audit logs,
  approvals, kill-switch file, pairing tokens, the workspace folder, TLS material, and build output.
- The pairing token is generated at runtime into the state dir (mode 0600), never stored in the repo.
- Run a secret scan before every push, and push only with the owner's explicit OK.
