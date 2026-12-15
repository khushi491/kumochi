import { Client } from "eve/client";

/**
 * Talks to the local eve agent over its HTTP session API (eve/client).
 * The eve server should listen on loopback only; the phone never talks to it directly.
 */
export interface EveEvent {
  type: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export type EveListener = (event: EveEvent) => void;

export class EveLink {
  private client: Client;
  private sessionId: string | undefined;
  private listeners = new Set<EveListener>();
  private streamAbort: AbortController | undefined;
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
    this.client = new Client({ baseUrl });
  }

  onEvent(fn: EveListener): void {
    this.listeners.add(fn);
  }

  async healthy(): Promise<boolean> {
    try {
      await this.client.health();
      return true;
    } catch {
      return false;
    }
  }

  get currentSessionId(): string | undefined {
    return this.sessionId;
  }

  async sendText(text: string): Promise<void> {
    if (!this.sessionId) {
      const created = await this.client.sessions.create({ message: text });
      this.sessionId = created.session.id;
      this.follow(created.session);
      return;
    }
    const session = this.client.sessions.attach(this.sessionId);
    await session.send(text);
  }

  async answer(interactionId: string, optionId: string): Promise<void> {
    if (!this.sessionId) return;
    await this.client.sessions.attach(this.sessionId).respond([{ interactionId, optionId }]);
  }

  async cancel(): Promise<void> {
    if (!this.sessionId) return;
    try {
      await this.client.sessions.attach(this.sessionId).cancel();
    } catch {
      // nothing running
    }
  }

  private follow(session: { stream: (o?: { startIndex?: number }) => AsyncIterable<unknown> }): void {
    this.streamAbort?.abort();
    void (async () => {
      try {
        for await (const ev of session.stream({ startIndex: 0 })) {
          for (const flat of flattenStreamLine(ev)) for (const l of this.listeners) l(flat);
        }
      } catch {
        // stream ended or eve went away; next message re-creates if needed
      }
    })();
  }
}

/** Normalizes one NDJSON stream line into flat events ({ type, data }). */
export function flattenStreamLine(line: unknown): EveEvent[] {
  if (!line || typeof line !== "object") return [];
  const o = line as Record<string, unknown>;
  if (Array.isArray(o.facts)) return o.facts.filter((f) => f && typeof f === "object") as EveEvent[];
  if (typeof o.type === "string") return [o as EveEvent];
  return [];
}

/** Maps eve stream events to device-protocol messages (see docs/DEVICE_PROTOCOL.md). */
export function toDeviceMessage(ev: EveEvent): Record<string, unknown> | undefined {
  const data = (ev.data ?? {}) as Record<string, unknown>;
  switch (ev.type) {
    case "content.completed":
      if (data.kind === "text" && typeof data.value === "string") {
        return { type: "assistant_text", text: data.value, final: data.phase === "reply" };
      }
      return undefined;
    case "call.requested":
      return { type: "tool_activity", phase: "requested", tool: data.toolName ?? (data.call as Record<string, unknown> | undefined)?.toolName };
    case "call.settled":
      return { type: "tool_activity", phase: "settled", outcome: data.outcome };
    case "interaction.opened": {
      const req = (data.request ?? {}) as Record<string, unknown>;
      return { type: "eve_interaction", interactionId: data.interactionId, kind: req.kind, prompt: req.prompt };
    }
    case "turn.settled":
      return { type: "turn_done", outcome: data.outcome };
    default:
      return undefined;
  }
}
