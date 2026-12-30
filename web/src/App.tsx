import { useEffect, useMemo, useRef, useState } from "react";
import { useIncidentSocket } from "./hooks/useIncidentSocket";
import { fetchConfig, injectFault, resetHealthy, simSocketUrl, triggerCall } from "./lib/api";
import { compactSummary, formatArgs, guardrailLabel, shortImage, toolLabel, toolOutcome } from "./lib/audit";
import { LAYOUT_FIXTURE } from "./lib/layout-fixture";
import type { GuardrailEvent, IncidentSnapshot, ToolAuditEvent, TranscriptTurn } from "./types";

function formatMttr(ms: number | null): string {
  if (ms === null) return "00:00";
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = String(Math.floor(total / 60)).padStart(2, "0");
  const seconds = String(total % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function statusTone(status: IncidentSnapshot["status"]): string {
  if (status === "recovered") return "bg-emerald-500/15 text-emerald-300 border-emerald-400/30";
  if (status === "escalated") return "bg-cyan-500/15 text-cyan-300 border-cyan-400/30";
  if (status === "idle") return "bg-slate-500/15 text-slate-300 border-slate-400/30";
  return "bg-amber-500/15 text-amber-300 border-amber-400/30";
}

function statusLabel(status: IncidentSnapshot["status"] | undefined): string {
  if (status === "escalated") return "handoff recorded";
  return status ?? "idle";
}

function ClampedText({ text, limit = 180 }: { text: string; limit?: number }) {
  const [open, setOpen] = useState(false);
  if (text.length <= limit) return <p className="mt-1 leading-6 wrap-anywhere">{text}</p>;
  return (
    <div className="mt-1">
      <p className="leading-6 wrap-anywhere">{open ? text : `${text.slice(0, limit)}...`}</p>
      <button type="button" className="mt-1 text-xs text-[var(--cyan)]" onClick={() => setOpen((value) => !value)}>
        {open ? "Show less" : "Show more"}
      </button>
    </div>
  );
}

export default function App() {
  const fixture =
    import.meta.env.DEV && new URLSearchParams(window.location.search).get("fixture") === "layout";
  const live = useIncidentSocket(!fixture);
  const snapshot = fixture ? LAYOUT_FIXTURE : live.snapshot;
  const setSnapshot = live.setSnapshot;
  const connected = fixture ? true : live.connected;
  const error = live.error;
  const partial = fixture ? null : live.partial;
  const [showAllRevisions, setShowAllRevisions] = useState(false);
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [simOn, setSimOn] = useState(false);
  const [simText, setSimText] = useState("What's the status of checkout-api?");
  const [now, setNow] = useState(Date.now());
  const [twilioConfigured, setTwilioConfigured] = useState(false);
  const [showEarlierTurns, setShowEarlierTurns] = useState(false);
  const [compactViewport, setCompactViewport] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 1279px)").matches,
  );
  const [phoneViewport, setPhoneViewport] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches,
  );
  const simRef = useRef<WebSocket | null>(null);
  const transcriptPane = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    void fetchConfig()
      .then((config) => setTwilioConfigured(config.twilioConfigured))
      .catch(() => setTwilioConfigured(false));
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    return () => {
      simRef.current?.close();
    };
  }, []);

  useEffect(() => {
    const compact = window.matchMedia("(max-width: 1279px)");
    const phoneQuery = window.matchMedia("(max-width: 767px)");
    const sync = () => {
      setCompactViewport(compact.matches);
      setPhoneViewport(phoneQuery.matches);
    };
    sync();
    compact.addEventListener("change", sync);
    phoneQuery.addEventListener("change", sync);
    return () => {
      compact.removeEventListener("change", sync);
      phoneQuery.removeEventListener("change", sync);
    };
  }, []);

  useEffect(() => {
    const pane = transcriptPane.current;
    if (pane && stickToBottom.current) pane.scrollTop = pane.scrollHeight;
  }, [snapshot?.transcripts.length, partial?.text, showEarlierTurns]);

  const mttr = useMemo(() => {
    if (!snapshot?.startedAt) return null;
    const end = snapshot.recoveredAt ?? now;
    return end - snapshot.startedAt;
  }, [snapshot, now]);

  const turns: TranscriptTurn[] = [
    ...(snapshot?.transcripts ?? []),
    ...(partial ? [partial] : []),
  ];
  const recentTurnLimit = 4;
  const hiddenTurnCount =
    phoneViewport && !showEarlierTurns ? Math.max(0, turns.length - recentTurnLimit) : 0;
  const visibleTurns = hiddenTurnCount > 0 ? turns.slice(-recentTurnLimit) : turns;
  const incidentActive = Boolean(
    snapshot && snapshot.incidentId !== "STANDBY" && snapshot.status !== "idle",
  );

  async function run(label: string, fn: () => Promise<IncidentSnapshot>) {
    setBusy(label);
    setNotice(null);
    try {
      const next = await fn();
      setSnapshot(next);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(null);
    }
  }

  function connectSimulator(incidentId: string): Promise<void> {
    simRef.current?.close();
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(simSocketUrl(incidentId));
      simRef.current = socket;
      socket.onopen = () => {
        socket.send(
          JSON.stringify({
            type: "setup",
            callSid: "SIM-LOCAL",
            from: "+15555550100",
            to: "+15555550199",
            direction: "inbound",
          }),
        );
        setSimOn(true);
        resolve();
      };
      socket.onerror = () => reject(new Error("Simulator connection failed"));
      socket.onclose = () => setSimOn(false);
    });
  }

  async function connectSim() {
    if (!snapshot || snapshot.incidentId === "STANDBY") {
      setNotice("Inject a SEV1 fault before starting the simulator.");
      return;
    }
    try {
      if (!simRef.current || simRef.current.readyState !== WebSocket.OPEN) {
        await connectSimulator(snapshot.incidentId);
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Simulator failed");
    }
  }

  async function sendSimPrompt() {
    if (!snapshot || snapshot.incidentId === "STANDBY") {
      setNotice("Inject a SEV1 fault before starting the simulator.");
      return;
    }
    if (!simText.trim()) {
      setNotice("Type a prompt before sending it.");
      return;
    }
    try {
      if (!simRef.current || simRef.current.readyState !== WebSocket.OPEN) {
        setNotice("Connect the simulator before sending a prompt.");
        return;
      }
      simRef.current.send(
        JSON.stringify({ type: "prompt", voicePrompt: simText.trim(), last: true }),
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Simulator failed");
    }
  }

  function bargeIn() {
    if (!simRef.current || simRef.current.readyState !== WebSocket.OPEN) {
      setNotice("Connect the simulator before barging in.");
      return;
    }
    simRef.current.send(
      JSON.stringify({
        type: "interrupt",
        utteranceUntilInterrupt: "Hold on",
        durationUntilInterruptMs: 200,
      }),
    );
  }

  const ready = snapshot?.cluster.servingReplicas ?? snapshot?.cluster.readyReplicas ?? 0;
  const desired = snapshot?.cluster.desiredReplicas ?? 0;
  const revisions = snapshot?.deploys.revisions ?? [];
  const visibleRevisions = showAllRevisions ? revisions : revisions.slice(0, 3);
  const replicaPct = desired > 0 ? Math.round((ready / desired) * 100) : 0;
  const replicaFill = snapshot?.cluster.healthy ? Math.max(replicaPct, 8) : Math.max(replicaPct, 8);
  function guardrailFor(tool: ToolAuditEvent): GuardrailEvent | undefined {
    return (snapshot?.guardrails ?? [])
      .filter((event) => event.action === tool.name && Math.abs(event.ts - tool.ts) < 5000)
      .sort((a, b) => Math.abs(a.ts - tool.ts) - Math.abs(b.ts - tool.ts))[0];
  }

  return (
    <div className="war-room">
      <header className="panel px-3 py-2">
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <div className="text-[11px] uppercase tracking-[0.24em] text-[var(--muted)]">pagecall</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold wrap-anywhere">{snapshot?.title ?? "War Room"}</h1>
              <span className="mono rounded-md border border-[var(--line)] px-2 py-0.5 text-xs text-[var(--cyan)]">
                {snapshot?.incidentId ?? "loading"}
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full border border-red-400/30 bg-red-500/15 px-3 py-1 text-xs font-semibold text-red-300">
              {snapshot?.severity ?? "SEV1"}
            </span>
            <span className={`rounded-full border px-3 py-1 text-xs font-semibold uppercase ${statusTone(snapshot?.status ?? "idle")}`}>
              {statusLabel(snapshot?.status)}
            </span>
            <span className="mono rounded-md border border-[var(--line)] bg-black/20 px-3 py-1 text-sm">
              MTTR {formatMttr(mttr)}
            </span>
            <span className={`rounded-md px-3 py-1 text-xs font-semibold ${snapshot?.k8sMode === "live" ? "bg-emerald-500/15 text-emerald-300" : "bg-cyan-500/15 text-cyan-300"}`}>
              {snapshot?.k8sMode === "live" ? "LIVE K8S" : "SANDBOX"}
            </span>
            <span className={`text-xs ${connected ? "text-emerald-300" : "text-[var(--muted)]"}`}>
              {connected ? "UI stream live" : "UI stream idle"}
            </span>
          </div>
        </div>
        <div className="mt-2 flex flex-col gap-2 border-t border-[var(--line)] pt-2 lg:flex-row lg:items-center">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="rounded-lg bg-red-500 px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
              disabled={Boolean(busy)}
              onClick={() => void run("inject", injectFault)}
            >
              {busy === "inject" ? "Injecting..." : "Inject SEV1 Fault"}
            </button>
            <button
              type="button"
              className="rounded-lg bg-emerald-400 px-3 py-1.5 text-sm font-semibold text-slate-950 disabled:opacity-50"
              disabled={Boolean(busy)}
              onClick={() => void run("reset", resetHealthy)}
            >
              {busy === "reset" ? "Resetting..." : "Reset Healthy"}
            </button>
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center">
            <label htmlFor="outbound-phone" className="sr-only">
              Trigger outbound call
            </label>
            <input
              id="outbound-phone"
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              placeholder="Outbound phone, E.164"
              className="w-full flex-1 rounded-lg border border-[var(--line)] bg-black/30 px-3 py-1.5 text-sm outline-none"
            />
            <button
              type="button"
              className="rounded-lg bg-amber-400 px-3 py-1.5 text-sm font-semibold whitespace-nowrap text-slate-950 disabled:opacity-50"
              disabled={Boolean(busy)}
              onClick={() =>
                void run("call", async () => {
                  const result = await triggerCall(phone);
                  if (result.call && typeof result.call === "object" && "skipped" in result.call) {
                    setNotice(String((result.call as { reason?: string }).reason ?? "Call skipped"));
                  }
                  return result;
                })
              }
            >
              {busy === "call" ? "Calling..." : "Call"}
            </button>
          </div>
        </div>
        {(error || notice) && (
          <p className="mt-2 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100 wrap-anywhere">
            {error || notice}
          </p>
        )}
        {compactViewport && incidentActive && (
          <div className="compact-pin mt-2 flex items-center justify-between gap-3 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2">
            <div>
              <div className="text-[11px] uppercase tracking-[0.16em] text-amber-200">Verbal confirmation PIN</div>
              <p className="text-xs text-[var(--muted)]">Keep this nearby while the incident is active.</p>
            </div>
            <div className="mono text-2xl font-semibold tracking-[0.22em] text-amber-300">
              {snapshot?.pin ?? "----"}
            </div>
          </div>
        )}
      </header>

      <main className="war-grid">
        <section className="panel war-col fill-pane p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold uppercase tracking-[0.18em] text-[var(--muted)]">Live Voice Transcript</h2>
            <span className="text-xs text-[var(--muted)]">{snapshot?.callActive ? "call active" : "no active call"}</span>
          </div>
          <div
            ref={transcriptPane}
            className="transcript-pane scroll-pane fill-pane space-y-3 pr-1"
            aria-live="polite"
            aria-relevant="additions"
            onScroll={(event) => {
              const pane = event.currentTarget;
              stickToBottom.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48;
            }}
          >
            {turns.length === 0 && (
              <p className="text-sm text-[var(--muted)]">
                Inject a fault, then place a call or use the ConversationRelay simulator.
              </p>
            )}
            {hiddenTurnCount > 0 && (
              <button
                type="button"
                className="w-full rounded-lg border border-[var(--line)] px-3 py-2 text-left text-xs text-[var(--cyan)]"
                onClick={() => setShowEarlierTurns(true)}
              >
                Show {hiddenTurnCount} earlier {hiddenTurnCount === 1 ? "turn" : "turns"}
              </button>
            )}
            {phoneViewport && showEarlierTurns && turns.length > recentTurnLimit && (
              <button
                type="button"
                className="w-full rounded-lg border border-[var(--line)] px-3 py-2 text-left text-xs text-[var(--cyan)]"
                onClick={() => setShowEarlierTurns(false)}
              >
                Show recent turns only
              </button>
            )}
            {visibleTurns.map((turn) => (
              <article
                key={`${turn.id}-${turn.ts}-${turn.text}`}
                className={`rounded-xl border px-3 py-2 ${
                  turn.role === "caller"
                    ? "border-cyan-400/20 bg-cyan-500/10"
                    : turn.role === "agent"
                      ? "border-amber-400/20 bg-amber-500/10"
                      : "border-[var(--line)] bg-black/20"
                }`}
              >
                <div className="mb-1 flex items-center justify-between gap-2 text-[11px] uppercase tracking-[0.16em] text-[var(--muted)]">
                  <span>{turn.role}</span>
                  <span>
                    {turn.interrupted ? "barge-in" : turn.partial ? "streaming" : new Date(turn.ts).toLocaleTimeString()}
                  </span>
                </div>
                <p className="text-sm leading-6 wrap-anywhere">{turn.text}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="war-col fill-pane min-w-0">
          <div className="panel audit-panel flex min-h-0 flex-1 flex-col p-4">
            <h2 className="text-sm font-semibold uppercase tracking-[0.18em] text-[var(--muted)]">
              Tool Execution & Audit
            </h2>
            <p className="mt-1 mb-2 text-xs leading-5 text-[var(--muted)]">
              One line per commander action. Open a row for inputs, the full result, and any PIN decision. Records stay in this incident room.
            </p>
            <div className="audit-pane scroll-pane fill-pane space-y-1.5 pb-2">
              {(snapshot?.tools ?? []).length === 0 && (
                <p className="text-sm text-[var(--muted)]">No tools have run on this incident yet.</p>
              )}
              {(snapshot?.tools ?? []).map((tool) => {
                const guardrail = guardrailFor(tool);
                const args = formatArgs(tool.args);
                return (
                  <details key={tool.id} className="rounded-lg border border-[var(--line)] bg-[var(--panel-2)] px-3 py-1.5">
                    <summary className="cursor-pointer list-none">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm text-[var(--cyan)]">{toolLabel(tool.name)}</span>
                        <span className={`shrink-0 text-xs ${tool.ok ? "text-emerald-300" : "text-red-300"}`}>
                          {toolOutcome(tool.ok, tool.name)} · {tool.latencyMs} ms
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between gap-2">
                        <p className="truncate text-xs text-[var(--muted)]">{compactSummary(tool.summary)}</p>
                        <span className="shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--cyan)]">Details</span>
                      </div>
                    </summary>
                    <div className="mt-2 space-y-1 border-t border-[var(--line)] pt-2 text-xs text-[var(--muted)]">
                      <p>{tool.name} · {new Date(tool.ts).toLocaleTimeString()}</p>
                      {args && <p className="wrap-anywhere">{args}</p>}
                      <p className="wrap-anywhere text-sm">{tool.summary}</p>
                      {guardrail && (
                        <p className={guardrail.allowed ? "text-emerald-300" : "text-red-300"}>
                          Guardrail {guardrail.allowed ? "allowed" : "rejected"}: {guardrail.detail}
                        </p>
                      )}
                    </div>
                  </details>
                );
              })}
            </div>
          </div>

          <div className="panel cluster-panel min-h-0 overflow-auto p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold uppercase tracking-[0.18em] text-[var(--muted)]">
                Cluster Health & Rollout
              </h2>
              <span className={`text-xs font-semibold ${snapshot?.cluster.healthy ? "text-emerald-300" : "text-red-300"}`}>
                {snapshot?.cluster.healthy ? "HEALTHY" : "DEGRADED"}
              </span>
            </div>
            <div className="mb-3">
              <div className="mb-1 flex flex-wrap justify-between gap-2 text-xs text-[var(--muted)]">
                <span>
                  {ready}/{desired} ready · rev {snapshot?.cluster.revision ?? "-"}
                </span>
                <span className="mono wrap-anywhere" title={snapshot?.cluster.image}>
                  {shortImage(snapshot?.cluster.image)}
                </span>
              </div>
              <div className="h-2.5 overflow-hidden rounded-full bg-slate-800 ring-1 ring-white/10">
                <div
                  className={`h-full transition-all duration-500 ${snapshot?.cluster.healthy ? "bg-emerald-400" : "bg-red-500"}`}
                  style={{ width: `${Math.min(100, replicaFill)}%` }}
                />
              </div>
            </div>
            <div className="space-y-2">
              {(snapshot?.cluster.pods ?? []).map((pod) => (
                <div key={pod.name} className="pod-row rounded-lg border border-[var(--line)] px-3 py-2 text-xs">
                  <span className="mono wrap-anywhere">{pod.name}</span>
                  <span className={pod.terminating ? "text-[var(--muted)]" : pod.ready ? "text-emerald-300" : "text-red-300"}>
                    {pod.terminating ? "Terminating" : pod.reason || pod.phase} · {pod.restarts}{" "}
                    {pod.restarts === 1 ? "restart" : "restarts"}
                  </span>
                </div>
              ))}
            </div>
            {(snapshot?.cluster.terminatingPods ?? 0) > 0 && (
              <p className="mt-2 text-xs text-[var(--muted)]">
                {snapshot?.cluster.terminatingPods} older pod
                {snapshot?.cluster.terminatingPods === 1 ? " is" : "s are"} still shutting down and not counted as a current failure.
              </p>
            )}
            <div className="mt-3 space-y-1">
              {visibleRevisions.map((rev) => (
                <div key={rev.replicaSet} className="text-xs text-[var(--muted)] wrap-anywhere">
                  rev {rev.revision} · {shortImage(rev.image)} · {rev.changeCause || "no change cause"}
                  {rev.current ? " · current" : ""}
                </div>
              ))}
              {revisions.length > 3 && (
                <button
                  type="button"
                  className="text-xs text-[var(--cyan)]"
                  onClick={() => setShowAllRevisions((value) => !value)}
                >
                  {showAllRevisions ? "Show latest 3 revisions" : `Show all ${revisions.length} revisions`}
                </button>
              )}
            </div>
          </div>
        </section>

        <section className="war-col fill-pane min-w-0 span-full">
          <div className="panel p-3">
            <h2 className="mb-2 text-sm font-semibold uppercase tracking-[0.18em] text-[var(--muted)]">
              Safety Guardrail
            </h2>
            {!compactViewport && (
              <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-3 text-center">
                <div className="text-xs uppercase tracking-[0.2em] text-amber-200">Verbal confirmation PIN</div>
                <div className="mono mt-1 text-3xl font-semibold tracking-[0.28em] text-amber-300">
                  {snapshot?.pin ?? "----"}
                </div>
                <p className="mt-1 text-xs text-[var(--muted)]">
                  Rollback and scale stay blocked until the caller reads this PIN back.
                </p>
              </div>
            )}
            <div className="guardrail-pane scroll-pane mt-3 space-y-2">
              {(snapshot?.guardrails ?? []).length === 0 && (
                <p className="text-sm text-[var(--muted)]">No mutating actions attempted yet.</p>
              )}
              {(snapshot?.guardrails ?? []).map((event) => (
                <div key={event.id} className="rounded-lg border border-[var(--line)] px-3 py-2 text-xs wrap-anywhere">
                  <span className={event.allowed ? "text-emerald-300" : "text-red-300"}>
                    {event.allowed ? "ALLOWED" : "REJECTED"}
                  </span>{" "}
                  {guardrailLabel(event.action, event.allowed, event.detail)}
                </div>
              ))}
            </div>
            {snapshot?.escalation && (
              <div className="mt-3 rounded-lg border border-cyan-400/30 bg-cyan-500/10 px-3 py-2 text-sm text-cyan-200 wrap-anywhere">
                <div className="text-[11px] uppercase tracking-[0.16em] text-cyan-300">
                  War Room handoff recorded
                </div>
                <p className="mt-1">Notes saved for the on-call engineer. No person was paged.</p>
                <ClampedText text={snapshot.escalation.reason} />
              </div>
            )}
            {snapshot?.postmortem && (
              <div className="mt-3 rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-100 wrap-anywhere">
                <div className="text-[11px] uppercase tracking-[0.16em] text-emerald-300">
                  Postmortem summary
                </div>
                <ClampedText text={snapshot.postmortem.summary} />
              </div>
            )}
          </div>

          <details className="panel simulator-panel p-3">
            <summary className="cursor-pointer text-sm font-semibold uppercase tracking-[0.18em] text-[var(--muted)]">
              ConversationRelay Simulator
            </summary>
            <p className="mt-2 mb-2 text-xs leading-5 text-[var(--muted)]">
              Review the voice loop without a phone. Connect, send a prompt, then barge in while the commander is speaking.
            </p>
            <label className="sr-only" htmlFor="sim-prompt">
              Simulator prompt
            </label>
            <textarea
              id="sim-prompt"
              value={simText}
              onChange={(event) => setSimText(event.target.value)}
              className="mb-2 h-20 w-full rounded-lg border border-[var(--line)] bg-black/30 px-3 py-2 text-sm outline-none"
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="rounded-lg border border-[var(--line)] px-3 py-2 text-sm"
                onClick={() => void connectSim()}
              >
                {simOn ? "Connected" : "Connect"}
              </button>
              <button
                type="button"
                className="rounded-lg bg-cyan-400 px-3 py-2 text-sm font-semibold text-slate-950"
                onClick={() => void sendSimPrompt()}
              >
                Send prompt
              </button>
              <button
                type="button"
                className="rounded-lg border border-[var(--line)] px-3 py-2 text-sm"
                onClick={bargeIn}
              >
                Barge in
              </button>
            </div>
          </details>
        </section>
      </main>
      <p className="px-1 text-xs text-[var(--muted)]">
        {twilioConfigured
          ? "Live Twilio calling is configured."
          : "Outbound calls need Twilio credentials and a public URL. Local review can use the simulator instead."}
      </p>
    </div>
  );
}
