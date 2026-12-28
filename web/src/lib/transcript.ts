import type { IncidentSnapshot, TranscriptTurn } from "../types";

export function reconcilePartial(
  snapshot: IncidentSnapshot | null,
  partial: TranscriptTurn | null,
): TranscriptTurn | null {
  if (!partial) return null;
  if (!snapshot) return partial;

  const finalized = snapshot.transcripts.filter((turn) => !turn.partial);
  const last = finalized[finalized.length - 1];
  if (!last) return partial;

  if (last.ts >= partial.ts) return null;

  const partialText = partial.text.trim();
  if (
    partial.role === "agent" &&
    partialText &&
    finalized.some(
      (turn) =>
        turn.role === "agent" &&
        turn.ts >= partial.ts &&
        (turn.text === partial.text ||
          turn.text.startsWith(partialText) ||
          partialText.startsWith(turn.text)),
    )
  ) {
    return null;
  }

  return partial;
}

export function applyTranscriptEvent(
  snapshot: IncidentSnapshot | null,
  turn: TranscriptTurn,
): { snapshot: IncidentSnapshot | null; partial: TranscriptTurn | null } {
  if (turn.clearPartial || (turn.id === "partial" && !turn.partial && !turn.text)) {
    return { snapshot, partial: null };
  }
  if (turn.partial) {
    return { snapshot, partial: turn };
  }
  if (!snapshot) {
    return { snapshot, partial: null };
  }
  return {
    snapshot: {
      ...snapshot,
      transcripts: [...snapshot.transcripts.filter((item) => item.id !== turn.id), turn],
    },
    partial: null,
  };
}
