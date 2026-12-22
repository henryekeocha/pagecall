import { useEffect, useRef, useState } from "react";
import { fetchCurrent, uiSocketUrl } from "../lib/api";
import type { IncidentSnapshot, TranscriptTurn, UiEvent } from "../types";

export function useIncidentSocket() {
  const [snapshot, setSnapshot] = useState<IncidentSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [partial, setPartial] = useState<TranscriptTurn | null>(null);
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let cancelled = false;
    let retry: number | undefined;

    async function boot() {
      try {
        const current = await fetchCurrent();
        if (cancelled) return;
        setSnapshot(current);
        setError(null);
        connect(current.incidentId);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load incident");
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
          setSnapshot(message.payload as IncidentSnapshot);
          setPartial(null);
          return;
        }
        if (message.type === "transcript") {
          const turn = message.payload as TranscriptTurn;
          if (turn.partial) {
            setPartial(turn);
            return;
          }
          setPartial(null);
          setSnapshot((prev) =>
            prev
              ? { ...prev, transcripts: [...prev.transcripts.filter((item) => item.id !== turn.id), turn] }
              : prev,
          );
        }
        if (message.type === "tool" || message.type === "guardrail" || message.type === "barge_in") {
          void fetchCurrent().then(setSnapshot).catch(() => undefined);
        }
      };
    }

    void boot();
    const poll = window.setInterval(() => {
      void fetchCurrent()
        .then((current) => {
          setSnapshot(current);
          const activeId = current.incidentId;
          const socket = socketRef.current;
          const socketUrl = socket?.url ?? "";
          if (
            activeId !== "STANDBY" &&
            (socket?.readyState !== WebSocket.OPEN || !socketUrl.includes(encodeURIComponent(activeId)))
          ) {
            connect(activeId);
          }
        })
        .catch(() => undefined);
    }, 4000);

    return () => {
      cancelled = true;
      window.clearInterval(poll);
      if (retry) window.clearTimeout(retry);
      socketRef.current?.close();
    };
  }, []);

  return { snapshot, setSnapshot, connected, error, partial };
}
