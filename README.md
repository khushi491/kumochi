# Kumochi

Kumochi is an always-on voice companion built on [eve](https://eve.dev), Vercel's filesystem-first
framework for durable TypeScript agents. The agent runs on your own PC. Your phone is its microphone,
speaker, and screen, through a small web app (PWA) that the PC serves on your local network.

The agent gets **scoped control of the PC**: full access to one dedicated workspace folder. Anything
outside that folder, and every shell command or install, waits for your explicit approval on the phone.
Every action is written to an audit log, and a kill switch stops everything.

> Status: early scaffold / prototype. Not hardened for real use yet. See the threat model below.

## Features in this scaffold

- eve agent with guarded tools: `list_files`, `read_file`, `write_file`, `delete_path`, `run_command`, `install_packages`.
- Permission layer (`agent/lib/policy/`): workspace allowlist with real-path resolution (blocks `../` traversal
  and symlink escapes), confirm-before-act from the phone with default deny on timeout, append-only JSONL
  audit log, and a kill switch.
- Phone bridge (`bridge/`): PWA + WebSocket server with pairing-token auth. The screen shows the transcript,
  pending approvals (Approve / Deny), the kill switch, and the audit log.
- Speech uses the free browser Web Speech API (speech recognition and `speechSynthesis`). No paid APIs.
- Pluggable model config that defaults to a local Ollama model. Paid providers stay off unless you opt in.
- Device protocol doc (`docs/DEVICE_PROTOCOL.md`) so a future ESP32 desk robot can use the same bridge.

## Architecture

```text
Phone PWA ──WebSocket (pairing token)──▶ Kumochi bridge ──HTTP/NDJSON──▶ eve agent (127.0.0.1)
                                            │                               │ tools
                                            └──── state dir ~/.kumochi ◀────┘ permission layer
                                                     │
                                         workspace ~/kumochi-workspace
```

More detail: [docs/DESIGN.md](docs/DESIGN.md).

## Requirements

- Node.js 24 or newer (eve's minimum). The scaffold pins `engines: node 26.x`.
- For real conversations: a local model server with tool-calling support, e.g. [Ollama](https://ollama.com).
- A phone browser on the same LAN. Speech recognition works best in Chrome on Android.

## Run

```bash
npm install
cp .env.example .env        # edit paths if you like

# 1. Start a local model (free), e.g.:
#    ollama pull gpt-oss:20b && OLLAMA_CONTEXT_LENGTH=64000 ollama serve

# 2. Start the eve agent on loopback only:
npx eve dev --no-ui --host 127.0.0.1 --port 2000

# 3. Start the phone bridge (prints the pairing token):
npm run bridge
```

Open `http://<pc-lan-address>:8787` on the phone and enter the pairing token.

Other commands:

```bash
npm test          # unit + bridge tests
npm run typecheck
npm run status    # kill switch state and paths
npm run audit     # print the audit log
npm run kill      # engage the kill switch locally
npm run unkill    # release it locally
```

### Microphone caveat

Browsers only allow microphone access and speech recognition in a **secure context**: HTTPS, or
`http://localhost`. Over plain HTTP on a LAN address, the phone will probably block the mic, and the text
box still works. Plan: serve the bridge over HTTPS with a locally trusted certificate. Installing the PWA
to the home screen also needs HTTPS.

## Model configuration

| `KUMOCHI_MODEL_PROVIDER` | What it uses | Cost |
| --- | --- | --- |
| `ollama` (default) | Local Ollama at `http://127.0.0.1:11434/v1` | Free |
| `local` | Any local OpenAI-compatible server (LM Studio, llama.cpp, vLLM) via `KUMOCHI_MODEL_BASE_URL` | Free |
| `gateway` | A Vercel AI Gateway model id | Paid; only if `KUMOCHI_ALLOW_PAID_MODELS=true` |

Pick a local model with native tool calling (eve's docs suggest `gpt-oss:20b`, `qwen3`, `gemma4`).
Small local models are weaker at tool use, so expect more mistakes than with hosted frontier models.
Hosted keys (OpenAI, Gemini, AI Gateway) should only be configured deliberately by the owner.

## Permission model

- **Workspace** (`KUMOCHI_WORKSPACE`, default `~/kumochi-workspace`): list, read, write, and delete run
  immediately and are audited.
- **Outside the workspace**, and **all shell commands and installs**: the tool creates a pending request,
  the phone shows it, and the tool waits. Approve runs it; deny, timeout (default 120 s), or the kill
  switch means it does not run.
- **Path safety**: paths are resolved to real paths with symlinks followed, including dangling symlinks and
  paths that do not exist yet. Traversal, look-alike sibling folders, and symlinks pointing outside are
  treated as outside. Writes do not follow a final symlink.
- **State dir** (`KUMOCHI_STATE_DIR`, default `~/.kumochi`): holds the audit log, approvals, kill switch,
  and pairing token. Tools can never read or change it, and it may not overlap the workspace.
- **Audit log**: `~/.kumochi/audit.jsonl`.
- **Kill switch**: phone button or `npm run kill`. Blocks new actions, cancels pending confirmations,
  refuses approvals, and kills running approved commands.

## Threat model and honest critique

**What this protects against:** accidental damage by the agent inside normal use, casual mistakes like
`../` paths, symlinks planted in the workspace, and actions nobody confirmed.

**What it does not protect against:**

- **Approved shell commands are full access.** Once you approve a shell command, it runs as your user with
  your permissions. It can read anything you can, change system settings, or tamper with Kumochi's own
  state dir, audit log, and kill switch. The permission layer is enforced by application code, not by the
  OS. Real containment needs a separate OS user, container, or sandbox for commands.
- **Same-user tampering.** Any program running as your user can edit the audit log or approval files. The
  log is append-only by convention, not tamper-proof.
- **Always-on microphone.** Continuous listening captures other people in the room and anything said near
  the phone. In Chrome, speech recognition may send audio to the browser vendor's servers, which undercuts
  "runs locally". Consider push-to-talk, a visible listening indicator, and local STT later.
- **LAN exposure.** The bridge listens on all interfaces by default. Traffic is plain HTTP/WS, so anyone on
  the same network can see the pairing token and transcripts. A shared token has no per-device identity or
  expiry until rotated (`KUMOCHI_ROTATE_TOKEN=true`). Use HTTPS/WSS, bind to a trusted interface, and do not
  expose the port beyond your LAN. Keep the eve server on loopback.
- **Confirmation fatigue.** If many harmless actions need approval, people start approving without reading.
  Keep the workspace useful enough that most work stays inside it, show clear summaries, and never add
  "approve all".
- **Prompt injection driving tools.** Files, command output, or speech from other people can contain
  instructions for the model. The guard limits the damage to what gets approved, but a convincing injected
  request can still trick a person into approving it. Read every approval summary carefully.
- **Kill switch limits.** It stops Kumochi's guarded actions and running commands it started. It cannot undo
  what already happened.
- **Phone as the authority.** Whoever holds an unlocked, paired phone can approve actions and release the
  kill switch.

## eve notes

- eve 1.15.0. Tools are files in `agent/tools/` using `defineTool`; built-in tools are disabled with
  `disableTool()` and `defaultTools: false`.
- eve has native human-in-the-loop approvals (`approval` on tools). Kumochi uses its own confirmation store
  instead, because it needs a timeout with default deny, a kill switch that cancels pending requests, and
  decisions that work even if the eve session is not the one being viewed. Trade-off: a waiting tool call
  holds the turn open instead of using eve's durable pause/resume.
- eve supports WebSocket routes in custom channels. The bridge is a separate process for now so it can run
  independently of the eve dev server.
- Local models are configured through the AI SDK OpenAI-compatible provider, as eve's docs describe.

## Next steps

1. End-to-end run with Ollama on the target PC.
2. HTTPS on the LAN for microphone access and PWA install.
3. OS-level isolation for approved shell commands.
4. Per-device pairing with revocable tokens.
5. ESP32 client using the device protocol, with audio streamed to the PC.

## License

MIT. See [LICENSE](LICENSE).
