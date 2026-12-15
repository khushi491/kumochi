# Kumochi device protocol (v1)

The phone PWA, and later an ESP32 desk robot (for example M5Stack StackChan), talk to the
Kumochi bridge on the PC over one WebSocket: `ws://<pc-lan-address>:8787/ws`.
The protocol is transport-agnostic in spirit: JSON text frames for control, optional binary
frames for audio. Any device that can open a WebSocket can be a Kumochi "device".

## Connection and auth

1. Server sends `{ "v": 1, "type": "hello", "protocol": 1, "auth": "required" }`.
2. Device must send `{ "type": "auth", "token": "<pairing token>", "device": "phone-pwa" }` within 10 s.
3. Server replies `auth_ok` then `snapshot`, or `auth_failed` and closes (code 4401).
   After 5 failed attempts from one address within a minute, further attempts are refused (4429).

The token is never put in the URL, so it does not end up in logs or browser history.

## Device to bridge

| type | fields | meaning |
| --- | --- | --- |
| `auth` | `token, device` | pair/authenticate |
| `user_text` | `text` | a finished utterance (speech already transcribed on the device) or typed text |
| `approval_decision` | `id, decision: "approve" \| "deny"` | answer a pending Kumochi confirmation |
| `kill_switch` | `engage: true \| false` | engage (default) or release the kill switch |
| `get_state` | | ask for a fresh `snapshot` |
| `get_audit` | | ask for the latest audit entries |
| `eve_answer` | `interactionId, optionId` | answer an eve-native question (not used for Kumochi approvals) |
| `ping` | | keepalive |

Future audio streaming (ESP32): binary frames carry audio chunks, preceded by a text frame
`{ "type": "audio_start", "format": "pcm_s16le", "sampleRate": 16000, "channels": 1 }` and followed by
`{ "type": "audio_end" }`. Not implemented yet; the prototype transcribes on the phone with the
browser Web Speech API and sends `user_text`.

## Bridge to device

| type | fields | meaning |
| --- | --- | --- |
| `snapshot` | `killSwitch, pending, eve, workspace` | full state after auth or on change of kill switch |
| `pending` | `pending[]` | current pending confirmations (`id, kind, summary, details, expiresAt`) |
| `approval_result` | `id, ok, reason?` | result of an `approval_decision` |
| `kill_switch` | `state: { engaged, since?, by? }` | kill switch changed |
| `user_text` | `text, from` | echo of an accepted utterance (for the transcript) |
| `assistant_text` | `text, final` | agent reply; `final: true` for the reply part (spoken on the device) |
| `tool_activity` | `phase, tool?, outcome?` | tool call progress |
| `eve_interaction` | `interactionId, kind, prompt` | eve-native approval/question opened |
| `turn_done` | `outcome` | turn finished |
| `audit` | `entries[]` | audit log entries |
| `error` | `error, detail?` | error (`auth_required`, `kill_switch_engaged`, `eve_unreachable`, ...) |
| `pong` | | keepalive reply |

Future audio replies go back as binary frames bracketed by `tts_start` / `tts_end` text frames.

## Approval rule

Approvals are explicit button presses on a paired device. A spoken "yes" is never treated as
approval, because the microphone hears the room, not only the owner.
