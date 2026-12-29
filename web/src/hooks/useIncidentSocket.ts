import { useEffect, useRef, useState } from "react";
import { fetchCurrent, uiSocketUrl } from "../lib/api";
import { applyTranscriptEvent, reconcilePartial } from "../lib/transcript";
import type { IncidentSnapshot, TranscriptTurn, UiEvent } from "../types";

const MIN_FETCH_MS = 4000;
const POLL_CONNECTED_MS = 20000;
const POLL_DISCONNECTED_MS = 8000;
const BACKOFF_START_MS = 2000;
const BACKOFF_MAX_MS = 60000;

function unavailableMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "War Room is unavailable.";
  if (/durable objects free tier|unavailable|failed to fetch|429|500/i.test(message)) {
    return "War Room is unavailable. Retrying with backoff.";
  }
  return message;
}

function pollDelay(snapshot: IncidentSnapshot | null, connected: boolean): number {
  if (!connected) return POLL_DISCONNECTED_MS;
  if (!snapshot || snapshot.incidentId === "STANDBY") return POLL_CONNECTED_MS;
  return POLL_CONNECTED_MS;
}

export function useIncidentSocket(enabled = true) {
  const [snapshot, setSnapshot] = useState<IncidentSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [partial, setPartial] = useState<TranscriptTurn | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const snapshotRef = useRef<IncidentSnapshot | null>(null);
  const partialRef = useRef<TranscriptTurn | null>(null);
  const connectedRef = useRef(false);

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
    let socketGeneration = 0;
    let backoffMs = BACKOFF_START_MS;
    let lastFetchAt = 0;

    function setLive(next: boolean) {
      connectedRef.current = next;
      setConnected(next);
    }

    function scheduleRetry() {
      if (cancelled || retry) return;
      const wait = backoffMs;
      backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs * 2);
      retry = window.setTimeout(() => {
        retry = undefined;
        void boot();
      }, wait);
    }

    async function loadCurrent(force = false): Promise<IncidentSnapshot | null> {
      const now = Date.now();
      if (!force && now - lastFetchAt < MIN_FETCH_MS) return snapshotRef.current;
      if (inFlight) return snapshotRef.current;
      inFlight = true;
      lastFetchAt = now;
      try {
        const current = await fetchCurrent();
        if (cancelled) return current;
        commitSnapshot(current);
        setError(null);
        backoffMs = BACKOFF_START_MS;
        return current;
      } catch (err) {
        if (!cancelled) setError(unavailableMessage(err));
        scheduleRetry();
        return null;
      } finally {
        inFlight = false;
      }
    }

    function connect(incidentId: string) {
      const previous = socketRef.current;
      socketGeneration += 1;
      const generation = socketGeneration;
      if (previous) {
        previous.onclose = null;
        previous.close();
      }
      if (!incidentId || incidentId === "STANDBY") {
        socketRef.current = null;
        setLive(false);
        return;
      }
      const socket = new WebSocket(uiSocketUrl(incidentId));
      socketRef.current = socket;
      socket.onopen = () => {
        if (cancelled || generation !== socketGeneration) return;
        setLive(true);
        backoffMs = BACKOFF_START_MS;
      };
      socket.onclose = () => {
        if (cancelled || generation !== socketGeneration) return;
        setLive(false);
        scheduleRetry();
      };
      socket.onerror = () => {
        if (cancelled || generation !== socketGeneration) return;
        setLive(false);
      };
      socket.onmessage = (event) => {
        if (cancelled || generation !== socketGeneration) return;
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
        }
      };
    }

    async function boot() {
      if (cancelled || document.hidden) return;
      const current = await loadCurrent(true);
      if (!current || cancelled) return;
      const socket = socketRef.current;
      if (socket?.readyState === WebSocket.OPEN && socket.url.includes(encodeURIComponent(current.incidentId))) {
        return;
      }
      connect(current.incidentId);
    }

    async function poll() {
      if (cancelled || document.hidden) return;
      const current = await loadCurrent(false);
      if (!current || cancelled) return;
      const socket = socketRef.current;
      const socketUrl = socket?.url ?? "";
      if (
        current.incidentId !== "STANDBY" &&
        (socket?.readyState !== WebSocket.OPEN || !socketUrl.includes(encodeURIComponent(current.incidentId)))
      ) {
        connect(current.incidentId);
      }
    }

    function schedulePoll() {
      if (pollTimer) window.clearTimeout(pollTimer);
      pollTimer = window.setTimeout(() => {
        void poll().finally(() => {
          if (!cancelled) schedulePoll();
        });
      }, pollDelay(snapshotRef.current, connectedRef.current));
    }

    function onVisibility() {
      if (!document.hidden) void boot();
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
      socketGeneration += 1;
      if (pollTimer) window.clearTimeout(pollTimer);
      if (retry) window.clearTimeout(retry);
      document.removeEventListener("visibilitychange", onVisibility);
      const socket = socketRef.current;
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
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
