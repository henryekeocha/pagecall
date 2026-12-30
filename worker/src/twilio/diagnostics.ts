import type { RelayInbound } from "./protocol";

export function relayDiagnostic(
  message: RelayInbound,
  timing: { at: number; sincePreviousMs: number | null },
): Record<string, string | number | boolean | null> {
  const entry: Record<string, string | number | boolean | null> = {
    event: "conversation_relay",
    type: message.type,
    at: timing.at,
    sincePreviousMs: timing.sincePreviousMs,
  };
  if (message.type === "prompt") entry.last = message.last;
  if (message.type === "interrupt") {
    entry.durationUntilInterruptMs = message.durationUntilInterruptMs ?? null;
  }
  if (message.type === "setup") {
    entry.reconnect = message.connectionType === "reconnect";
  }
  return entry;
}
