import { useEffect, useRef, useState } from "react";
import { fetchCurrent, uiSocketUrl } from "../lib/api";
import { applyTranscriptEvent, reconcilePartial } from "../lib/transcript";
import type { IncidentSnapshot, TranscriptTurn, UiEvent } from "../types";

function pollDelay(snapshot: IncidentSnapshot | null): number {
  if (!snapshot || snapshot.incidentId === "STANDBY") return 12000;
  if (snapshot.status === "investigating" || snapshot.status === "mitigating" || snapshot.callActive) {
    return 4000;
  }
  return 12000;
}

export function useIncidentSocket(enabled = true) {
  const [snapshot, setSnapshot] = useState<IncidentSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [partial, setPartial] = useState<TranscriptTurn | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const snapshotRef = useRef<IncidentSnapshot | null>(null);
  const partialRef = useRef<TranscriptTurn | null>(null);

  function commitSnapshot(next: IncidentSnapshot) {
    snapshotRef.current = next;
    setSnapshot(next);
    const reconciled = reconcilePartial(next, partialRef.current);
    partialRef.current = reconciled;
    setPartial(reconciled);
  }

  function commitPartial(next: TranscriptTurn | null) {
    partialRef.current = next;
    setPartial(next);
  }

  useEffect(() => {
    let cancelled = false;
    let retry: number | undefined;
    let pollTimer: number | undefined;
    let inFlight = false;

    async function boot() {
      if (inFlight || document.hidden) return;
      inFlight = true;
      try {
        const current = await fetchCurrent();
        if (cancelled) return;
        commitSnapshot(current);
        setError(null);
        connect(current.incidentId);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load incident");
      } finally {
        inFlight = false;
      }
    }

    function connect(incidentId: string) {
      socketRef.current?.close();
      if (!incidentId || incidentId === "STANDBY") {
        setConnected(false);
        return;
      }
      const socket = new WebSocket(uiSocketUrl(incidentId));
      socketRef.current = socket;
      socket.onopen = () => setConnected(true);
      socket.onclose = () => {
        setConnected(false);
        retry = window.setTimeout(() => {
          void boot();
        }, 1500);
      };
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as UiEvent;
        if (message.type === "snapshot" || message.type === "cluster" || message.type === "status") {
          commitSnapshot(message.payload as IncidentSnapshot);
          return;
        }
        if (message.type === "transcript") {
          const turn = message.payload as TranscriptTurn;
          const next = applyTranscriptEvent(snapshotRef.current, turn);
          snapshotRef.current = next.snapshot;
          setSnapshot(next.snapshot);
          commitPartial(next.partial);
          return;
        }
        if (message.type === "tool" || message.type === "guardrail" || message.type === "barge_in") {
          void poll();
        }
      };
    }

    async function poll() {
      if (cancelled || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const current = await fetchCurrent();
        if (cancelled) return;
        commitSnapshot(current);
        const activeId = current.incidentId;
        const socket = socketRef.current;
        const socketUrl = socket?.url ?? "";
        if (
          activeId !== "STANDBY" &&
          (socket?.readyState !== WebSocket.OPEN || !socketUrl.includes(encodeURIComponent(activeId)))
        ) {
          connect(activeId);
        }
      } catch {
        // Keep the last snapshot if a poll fails.
      } finally {
        inFlight = false;
      }
    }

    function schedulePoll() {
      if (pollTimer) window.clearTimeout(pollTimer);
      pollTimer = window.setTimeout(() => {
        void poll().finally(() => {
          if (!cancelled) schedulePoll();
        });
      }, pollDelay(snapshotRef.current));
    }

    function onVisibility() {
      if (!document.hidden) void poll();
    }

    if (!enabled) {
      return () => {
        cancelled = true;
      };
    }

    void boot().finally(() => {
      if (!cancelled) schedulePoll();
    });
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      if (pollTimer) window.clearTimeout(pollTimer);
      if (retry) window.clearTimeout(retry);
      document.removeEventListener("visibilitychange", onVisibility);
      socketRef.current?.close();
    };
  }, [enabled]);

  function setSnapshotSafe(
    next: IncidentSnapshot | null | ((prev: IncidentSnapshot | null) => IncidentSnapshot | null),
  ) {
    const resolved = typeof next === "function" ? next(snapshotRef.current) : next;
    snapshotRef.current = resolved;
    setSnapshot(resolved);
    const reconciled = reconcilePartial(resolved, partialRef.current);
    partialRef.current = reconciled;
    setPartial(reconciled);
  }

  return { snapshot, setSnapshot: setSnapshotSafe, connected, error, partial };
}
