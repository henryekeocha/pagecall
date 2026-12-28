import { describe, expect, it } from "vitest";
import type { IncidentSnapshot, TranscriptTurn } from "../types";
import { applyTranscriptEvent, reconcilePartial } from "./transcript";

function snapshot(transcripts: TranscriptTurn[]): IncidentSnapshot {
  return {
    incidentId: "INC-1",
    status: "recovered",
    severity: "SEV1",
    service: "checkout-api",
    title: "checkout-api SEV1",
    pin: "1234",
    startedAt: 1,
    recoveredAt: 2,
    mttrMs: 1,
    k8sMode: "live",
    callActive: true,
    callSid: "CA1",
    callerPhone: "+15555550100",
    transcripts,
    tools: [],
    guardrails: [],
    cluster: {
      mode: "live",
      namespace: "incident-demo",
      deployment: "checkout-api",
      desiredReplicas: 3,
      readyReplicas: 3,
      availableReplicas: 3,
      revision: "6",
      image: "checkout-api:v1.4.2",
      healthy: true,
      pods: [],
      warningEvents: [],
      summary: "healthy",
    },
    deploys: { deployment: "checkout-api", revisions: [], summary: "" },
    escalation: null,
    postmortem: null,
    spokenPreview: "",
  };
}

describe("War Room transcript streaming state", () => {
  it("drops a leftover streaming card once the finalized agent turn is in the snapshot", () => {
    const partial: TranscriptTurn = {
      id: "partial",
      ts: 20,
      role: "agent",
      text: "I tried to send the postmortem",
      partial: true,
    };
    const current = snapshot([
      { id: "caller-1", ts: 10, role: "caller", text: "Please write the postmortem." },
      {
        id: "agent-1",
        ts: 30,
        role: "agent",
        text: "The postmortem summary is logged in the War Room.",
      },
    ]);
    expect(reconcilePartial(current, partial)).toBeNull();
  });

  it("keeps the streaming card while the agent turn is still in flight", () => {
    const partial: TranscriptTurn = {
      id: "partial",
      ts: 20,
      role: "agent",
      text: "Checkout API is",
      partial: true,
    };
    const current = snapshot([
      { id: "caller-1", ts: 10, role: "caller", text: "What is the status?" },
    ]);
    expect(reconcilePartial(current, partial)).toEqual(partial);
  });

  it("clears the placeholder when a turn completes, errors, or is interrupted", () => {
    const current = snapshot([{ id: "caller-1", ts: 10, role: "caller", text: "status" }]);

    expect(
      applyTranscriptEvent(current, {
        id: "agent-1",
        ts: 30,
        role: "agent",
        text: "Checkout API is healthy.",
      }).partial,
    ).toBeNull();

    expect(
      applyTranscriptEvent(current, {
        id: "sys-1",
        ts: 31,
        role: "system",
        text: "The commander hit an internal error.",
      }).partial,
    ).toBeNull();

    expect(
      applyTranscriptEvent(current, {
        id: "agent-2",
        ts: 32,
        role: "agent",
        text: "Checkout",
        interrupted: true,
      }).partial,
    ).toBeNull();

    expect(
      applyTranscriptEvent(current, {
        id: "partial",
        ts: 33,
        role: "agent",
        text: "",
        clearPartial: true,
      }).partial,
    ).toBeNull();
  });
});
