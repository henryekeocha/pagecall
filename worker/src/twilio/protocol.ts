import type { ConversationRelayInbound } from "../types";

export type RelayInbound =
  | {
      type: "setup";
      sessionId?: string;
      callSid?: string;
      from?: string;
      to?: string;
      direction?: string;
      customParameters?: Record<string, string>;
      connectionType?: string;
      reconnectAttempt?: number;
    }
  | { type: "prompt"; voicePrompt: string; lang?: string; last: boolean }
  | {
      type: "interrupt";
      utteranceUntilInterrupt?: string;
      durationUntilInterruptMs?: number;
    }
  | { type: "dtmf"; digit: string }
  | { type: "error"; description?: string }
  | { type: "info"; name?: string; value?: unknown };

export interface RelayTextMessage {
  type: "text";
  token: string;
  last: boolean;
  interruptible?: boolean;
}

export interface RelayEndMessage {
  type: "end";
  handoffData?: string;
}

export function parseRelayMessage(raw: string): RelayInbound | null {
  try {
    const parsed = JSON.parse(raw) as ConversationRelayInbound;
    if (!parsed || typeof parsed.type !== "string") return null;
    switch (parsed.type) {
      case "setup":
        return {
          type: "setup",
          sessionId: stringField(parsed.sessionId),
          callSid: stringField(parsed.callSid),
          from: stringField(parsed.from),
          to: stringField(parsed.to),
          direction: stringField(parsed.direction),
          customParameters: objectField(parsed.customParameters),
          connectionType: stringField(parsed.connectionType),
          reconnectAttempt:
            typeof parsed.reconnectAttempt === "number" ? parsed.reconnectAttempt : undefined,
        };
      case "prompt":
        return {
          type: "prompt",
          voicePrompt: stringField(parsed.voicePrompt) ?? "",
          lang: stringField(parsed.lang),
          last: parsed.last !== false,
        };
      case "interrupt":
        return {
          type: "interrupt",
          utteranceUntilInterrupt: stringField(parsed.utteranceUntilInterrupt),
          durationUntilInterruptMs:
            typeof parsed.durationUntilInterruptMs === "number"
              ? parsed.durationUntilInterruptMs
              : undefined,
        };
      case "dtmf":
        return { type: "dtmf", digit: stringField(parsed.digit) ?? "" };
      case "error":
        return { type: "error", description: stringField(parsed.description) };
      case "info":
        return {
          type: "info",
          name: stringField(parsed.name),
          value: parsed.value,
        };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function textToken(token: string, last: boolean): RelayTextMessage {
  return { type: "text", token, last, interruptible: true };
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function objectField(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}
