import { DurableObject } from "cloudflare:workers";
import { loadConfig, type AppConfig } from "../config";
import type { Env } from "../env";
import { json } from "../http";
import { createClusterClient } from "../k8s/factory";
import { emptyHealth } from "../k8s/summarize";
import { friendlyK8sError } from "../k8s/timeout";
import { createLlmClient } from "../llm/factory";
import { buildSystemPrompt } from "../llm/prompt";
import { formatCallerContext } from "../memory/format";
import { callDurationExceeded } from "../security/rate-limit";
import { sendSms } from "../twilio/rest";
import { isPinRequest } from "../twilio/pin-speech";
import { ConversationSession, type SessionSnapshot } from "../twilio/session";
import { redactInternalConfig } from "../llm/prompt";
import type {
  EscalationRecord,
  GuardrailEvent,
  IncidentSnapshot,
  IncidentStatus,
  PostmortemRecord,
  ToolAuditEvent,
  TranscriptTurn,
  UiEvent,
} from "../types";
import type { CallerMemory } from "./caller-memory";

interface SocketAttachment {
  role: "call" | "ui" | "sim";
}

interface InitPayload {
  incidentId: string;
  pin: string;
  service: string;
  title: string;
  injectFault: boolean;
}

const CLUSTER_CACHE_MS = 15000;
const CLUSTER_REFRESH_ALARM_MS = 20000;

export class IncidentRoom extends DurableObject<Env> {
  private session: ConversationSession | null = null;
  private callSocket: WebSocket | null = null;
  private clusterRefresh: Promise<void> | null = null;
  private clusterRefreshSeq = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS transcripts (
          id TEXT PRIMARY KEY,
          ts INTEGER NOT NULL,
          role TEXT NOT NULL,
          text TEXT NOT NULL,
          interrupted INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS tools (
          id TEXT PRIMARY KEY,
          ts INTEGER NOT NULL,
          name TEXT NOT NULL,
          args TEXT NOT NULL,
          latency_ms INTEGER NOT NULL,
          ok INTEGER NOT NULL,
          summary TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS guardrails (
          id TEXT PRIMARY KEY,
          ts INTEGER NOT NULL,
          action TEXT NOT NULL,
          allowed INTEGER NOT NULL,
          detail TEXT NOT NULL
        );
      `);
    });
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as SocketAttachment | null;
      if (attachment?.role === "call" || attachment?.role === "sim") {
        this.callSocket = ws;
      }
    }
  }

  private config(): AppConfig {
    return loadConfig(this.env);
  }

  private meta(key: string): string | null {
    return (
      this.ctx.storage.sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
        .toArray()[0]?.value ?? null
    );
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  async initialize(payload: InitPayload): Promise<IncidentSnapshot> {
    this.setMeta("incidentId", payload.incidentId);
    this.setMeta("pin", payload.pin);
    this.setMeta("service", payload.service);
    this.setMeta("title", payload.title);
    this.setMeta("status", payload.injectFault ? "investigating" : "idle");
    this.setMeta("severity", "SEV1");
    this.setMeta("startedAt", String(Date.now()));
    this.setMeta("recoveredAt", "");
    this.setMeta("callActive", "false");
    this.setMeta("callSid", "");
    this.setMeta("callerPhone", "");
    this.setMeta("callStartedAt", "");
    this.setMeta("escalation", "");
    this.setMeta("postmortem", "");
    this.setMeta("seenUnhealthy", payload.injectFault ? "false" : "");
    this.setMeta("callClosedFor", "");
    this.setMeta("callerOutcomeKey", "");
    this.setMeta("lastCallerText", "");
    this.setMeta("lastAgentText", "");
    this.setMeta("sessionState", "");
    this.setMeta("pinRequested", "");
    this.setMeta("clusterCache", "");
    this.setMeta("deployCache", "");
    this.setMeta("clusterFetchedAt", "");
    this.setMeta("clusterError", "");
    this.session?.clearSpoken();
    this.ctx.storage.sql.exec("DELETE FROM transcripts");
    this.ctx.storage.sql.exec("DELETE FROM tools");
    this.ctx.storage.sql.exec("DELETE FROM guardrails");
    await this.addTranscript("system", payload.injectFault
      ? `SEV1 opened for ${payload.service}. Fault injected.`
      : `Incident room ${payload.incidentId} is standing by.`);
    const snapshot = await this.getSnapshot();
    this.broadcast({ type: "snapshot", payload: snapshot });
    if (payload.injectFault) await this.scheduleNextAlarm();
    return snapshot;
  }

  async getSnapshot(): Promise<IncidentSnapshot> {
    const config = this.config();
    const cluster = this.readStoredCluster() ?? {
      ...emptyHealth(config.k8sMode, config.k8sNamespace, config.k8sDeployment),
    };
    const deploys = this.readStoredDeploys() ?? {
      deployment: config.k8sDeployment,
      revisions: [],
      summary: "Rollout history is refreshing.",
    };
    this.scheduleClusterRefresh();
    const startedAt = numberOrNull(this.meta("startedAt"));
    const recoveredAt = numberOrNull(this.meta("recoveredAt"));
    let status = (this.meta("status") as IncidentStatus | null) ?? "idle";
    const clusterReady = Boolean(this.meta("clusterFetchedAt"));
    if (
      clusterReady &&
      !cluster.healthy &&
      (status === "investigating" || status === "mitigating" || status === "idle")
    ) {
      this.setMeta("seenUnhealthy", "true");
    }
    const seenUnhealthy = this.meta("seenUnhealthy") === "true";
    if (
      clusterReady &&
      cluster.healthy &&
      seenUnhealthy &&
      (status === "investigating" || status === "mitigating")
    ) {
      status = "recovered";
      this.setMeta("status", "recovered");
      if (!recoveredAt) this.setMeta("recoveredAt", String(Date.now()));
    }
    const recovered = numberOrNull(this.meta("recoveredAt"));
    const now = Date.now();
    return {
      incidentId: this.meta("incidentId") ?? this.ctx.id.name ?? "unknown",
      status,
      severity: "SEV1",
      service: this.meta("service") ?? config.k8sDeployment,
      title: this.meta("title") ?? `${config.k8sDeployment} incident`,
      pin: this.meta("pin") ?? "0000",
      startedAt,
      recoveredAt: recovered,
      mttrMs: startedAt ? (recovered ?? now) - startedAt : null,
      k8sMode: config.k8sMode,
      callActive: this.meta("callActive") === "true",
      callSid: emptyToNull(this.meta("callSid")),
      callerPhone: emptyToNull(this.meta("callerPhone")),
      transcripts: this.readTranscripts(),
      tools: this.readTools(),
      guardrails: this.readGuardrails(),
      cluster,
      deploys,
      escalation: parseJson<EscalationRecord>(this.meta("escalation")),
      postmortem: parseJson<PostmortemRecord>(this.meta("postmortem")),
      spokenPreview:
        this.meta("callActive") === "true" ? (this.session?.spokenText ?? "") : "",
    };
  }

  async markInvestigating(reason: string): Promise<void> {
    this.setMeta("status", "investigating");
    this.setMeta("recoveredAt", "");
    this.setMeta("seenUnhealthy", "false");
    if (!this.meta("startedAt")) this.setMeta("startedAt", String(Date.now()));
    await this.addTranscript("system", reason);
    this.broadcast({ type: "status", payload: await this.getSnapshot() });
  }

  async markRecovered(reason: string): Promise<void> {
    this.setMeta("status", "recovered");
    if (!this.meta("recoveredAt")) this.setMeta("recoveredAt", String(Date.now()));
    await this.addTranscript("system", reason);
    await this.refreshCluster(true);
    await this.refreshUntilSettled();
    await this.persistCallerOutcome("recovered");
    this.broadcast({ type: "status", payload: await this.getSnapshot() });
  }

  async closeCall(reason: string): Promise<void> {
    const callSid = this.meta("callSid") || "unknown";
    const alreadyClosed =
      this.meta("callActive") !== "true" && this.meta("callClosedFor") === callSid;
    this.session?.abortInFlight(reason);
    this.session?.clearSpoken();
    this.setMeta("callActive", "false");
    if (this.callSocket) {
      try {
        this.callSocket.close(1000, reason);
      } catch {
        // Socket may already be closed.
      }
      this.callSocket = null;
    }
    if (alreadyClosed) {
      this.broadcast({ type: "status", payload: await this.getSnapshot() });
      return;
    }
    this.setMeta("callClosedFor", callSid);
    await this.addTranscript("system", `Call closed: ${humanCloseReason(reason)}`);
    this.keepResolvedStatus();
    await this.persistCallerOutcome(humanCloseReason(reason));
    this.broadcast({ type: "status", payload: await this.getSnapshot() });
  }

  private keepResolvedStatus(): void {
    const cluster = this.readStoredCluster();
    if (!this.meta("recoveredAt") || !cluster?.healthy) return;
    const status = this.meta("status");
    if (status === "escalated" || status === "mitigating" || status === "investigating") {
      this.setMeta("status", "recovered");
    }
  }

  async alarm(): Promise<void> {
    const config = this.config();
    const callStartedAt = numberOrNull(this.meta("callStartedAt"));
    if (
      this.meta("callActive") === "true" &&
      callDurationExceeded(callStartedAt, Date.now(), config.maxCallDurationSec)
    ) {
      await this.closeCall("max call duration reached");
      return;
    }
    if (this.meta("status") === "investigating" || this.meta("status") === "mitigating") {
      await this.refreshCluster();
      this.broadcast({ type: "cluster", payload: await this.getSnapshot() });
      await this.scheduleNextAlarm();
    }
  }

  private readStoredCluster(): IncidentSnapshot["cluster"] | null {
    return parseJson<IncidentSnapshot["cluster"]>(this.meta("clusterCache"));
  }

  private readStoredDeploys(): IncidentSnapshot["deploys"] | null {
    return parseJson<IncidentSnapshot["deploys"]>(this.meta("deployCache"));
  }

  private scheduleClusterRefresh(force = false): void {
    const fetchedAt = numberOrNull(this.meta("clusterFetchedAt")) ?? 0;
    if (!force && Date.now() - fetchedAt < CLUSTER_CACHE_MS) return;
    this.ctx.waitUntil(this.refreshCluster());
  }

  private async refreshUntilSettled(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const health = this.readStoredCluster();
      if (health?.healthy && (health.terminatingPods ?? 0) === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 700));
      await this.refreshCluster(true);
    }
  }

  private async refreshCluster(forceNew = false): Promise<void> {
    if (this.clusterRefresh && !forceNew) return this.clusterRefresh;
    if (forceNew && this.clusterRefresh) await this.clusterRefresh;
    const seq = ++this.clusterRefreshSeq;
    this.clusterRefresh = this.refreshClusterOnce(seq).finally(() => {
      if (this.clusterRefreshSeq === seq) this.clusterRefresh = null;
    });
    return this.clusterRefresh;
  }

  private async refreshClusterOnce(seq: number): Promise<void> {
    const config = this.config();
    try {
      const client = await createClusterClient(this.env, config);
      const [cluster, deploys] = await Promise.all([
        client.getHealth(config.k8sDeployment),
        client.inspectDeploys(config.k8sDeployment),
      ]);
      if (seq !== this.clusterRefreshSeq) return;
      this.setMeta("clusterCache", JSON.stringify(cluster));
      this.setMeta("deployCache", JSON.stringify(deploys));
      this.setMeta("clusterFetchedAt", String(Date.now()));
      this.setMeta("clusterError", "");
      let status = (this.meta("status") as IncidentStatus | null) ?? "idle";
      if (!cluster.healthy && (status === "investigating" || status === "mitigating" || status === "idle")) {
        this.setMeta("seenUnhealthy", "true");
      }
      if (
        cluster.healthy &&
        this.meta("seenUnhealthy") === "true" &&
        (status === "investigating" || status === "mitigating")
      ) {
        this.setMeta("status", "recovered");
        if (!this.meta("recoveredAt")) this.setMeta("recoveredAt", String(Date.now()));
      }
      this.broadcast({ type: "cluster", payload: await this.getSnapshot() });
    } catch (error) {
      if (seq !== this.clusterRefreshSeq) return;
      const summary = friendlyK8sError(error);
      const previous = this.readStoredCluster();
      if (previous) {
        this.setMeta("clusterCache", JSON.stringify({ ...previous, summary }));
      } else {
        const health = emptyHealth(config.k8sMode, config.k8sNamespace, config.k8sDeployment);
        health.summary = summary;
        this.setMeta("clusterCache", JSON.stringify(health));
      }
      if (seq !== this.clusterRefreshSeq) return;
      this.setMeta("clusterError", summary);
      this.setMeta("clusterFetchedAt", String(Date.now()));
      this.broadcast({ type: "cluster", payload: await this.getSnapshot() });
    }
  }

  private async scheduleNextAlarm(): Promise<void> {
    const config = this.config();
    const callStartedAt = numberOrNull(this.meta("callStartedAt"));
    const callDeadline =
      this.meta("callActive") === "true" && callStartedAt
        ? callStartedAt + config.maxCallDurationSec * 1000
        : null;
    const refreshAt =
      this.meta("status") === "investigating" || this.meta("status") === "mitigating"
        ? Date.now() + CLUSTER_REFRESH_ALARM_MS
        : null;
    const next = [callDeadline, refreshAt].filter((value): value is number => Boolean(value)).sort((a, b) => a - b)[0];
    if (next) await this.ctx.storage.setAlarm(next);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") === "websocket") {
      return this.acceptSocket(url);
    }
    if (url.pathname.endsWith("/snapshot")) {
      return json(await this.getSnapshot());
    }
    return new Response("Not found", { status: 404 });
  }

  private acceptSocket(url: URL): Response {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const role: SocketAttachment["role"] = url.pathname.includes("/ws/ui/")
      ? "ui"
      : url.pathname.includes("/ws/sim/")
        ? "sim"
        : "call";
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role } satisfies SocketAttachment);
    if (role !== "ui") {
      this.callSocket = server;
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = (ws.deserializeAttachment() as SocketAttachment | null) ?? { role: "ui" };
    if (attachment.role === "ui") {
      if (typeof message === "string" && message === "snapshot") {
        ws.send(JSON.stringify({ type: "snapshot", payload: await this.getSnapshot() } satisfies UiEvent));
      }
      return;
    }
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    const session = this.ensureSession(ws);
    await session.handleRaw(raw);
    this.saveSession(session);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    if (attachment?.role === "call" || attachment?.role === "sim") {
      this.session?.abortInFlight("socket-close");
      this.session?.clearSpoken();
      const wasActive = this.meta("callActive") === "true";
      this.setMeta("callActive", "false");
      this.callSocket = null;
      if (wasActive) {
        this.keepResolvedStatus();
        await this.persistCallerOutcome("call ended");
        this.broadcast({ type: "status", payload: await this.getSnapshot() });
      }
    }
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    ws.close(1011, "websocket error");
  }

  private ensureSession(ws: WebSocket): ConversationSession {
    if (this.session) return this.session;
    const config = this.config();
    const llm = createLlmClient(config);
    this.session = new ConversationSession(llm, {
      sendRelay: (payload) => {
        const socket = this.callSocket ?? ws;
        try {
          socket.send(JSON.stringify(payload));
        } catch {
          // Call socket closed mid-turn.
        }
      },
      onTranscript: async (role, text, extra) => {
        if (extra?.clearPartial) {
          this.broadcast({
            type: "transcript",
            payload: {
              id: "partial",
              ts: Date.now(),
              role,
              text: "",
              partial: false,
              clearPartial: true,
            } satisfies TranscriptTurn,
          });
          return;
        }
        if (extra?.partial) {
          this.broadcast({
            type: "transcript",
            payload: {
              id: "partial",
              ts: Date.now(),
              role,
              text,
              partial: true,
              interrupted: extra.interrupted,
            } satisfies TranscriptTurn,
          });
          return;
        }
        if (role === "caller") this.setMeta("lastCallerText", text);
        if (role === "agent" && !extra?.partial) this.setMeta("lastAgentText", text);
        if (role === "agent" && isPinRequest(text)) this.setMeta("pinRequested", "true");
        await this.addTranscript(role, text, extra?.interrupted, extra?.replaceLast);
      },
      onBargeIn: async (heard) => {
        this.broadcast({ type: "barge_in", payload: { heard, ts: Date.now() } });
      },
      onTool: async (event) => {
        const record: ToolAuditEvent = {
          id: crypto.randomUUID(),
          ts: Date.now(),
          ...event,
          summary: redactInternalConfig(event.summary),
        };
        this.ctx.storage.sql.exec(
          "INSERT INTO tools (id, ts, name, args, latency_ms, ok, summary) VALUES (?, ?, ?, ?, ?, ?, ?)",
          record.id,
          record.ts,
          record.name,
          JSON.stringify(record.args),
          record.latencyMs,
          record.ok ? 1 : 0,
          redactInternalConfig(record.summary),
        );
        if (event.name === "rollback_deployment" && event.ok) {
          this.setMeta("status", "mitigating");
          await this.refreshCluster(true);
          await this.refreshUntilSettled();
          const health = this.readStoredCluster();
          if (health?.healthy) {
            this.setMeta("status", "recovered");
            this.setMeta("recoveredAt", String(Date.now()));
            await this.persistCallerOutcome("recovered");
          }
        } else {
          this.scheduleClusterRefresh(true);
        }
        this.broadcast({ type: "tool", payload: record });
        this.broadcast({ type: "cluster", payload: await this.getSnapshot() });
      },
      onSetup: async (message) => {
        const reconnect = message.connectionType === "reconnect";
        this.setMeta("callActive", "true");
        this.setMeta("callSid", message.callSid ?? "");
        this.setMeta("callerPhone", message.from ?? "");
        if (!this.meta("callStartedAt")) this.setMeta("callStartedAt", String(Date.now()));
        this.setMeta("callClosedFor", "");
        if (this.meta("status") === "idle") this.setMeta("status", "investigating");
        await this.scheduleNextAlarm();
        if (!reconnect) {
          await this.addTranscript(
            "system",
            `Call connected from ${message.from ?? "unknown caller"}.`,
          );
        } else {
          await this.addTranscript("system", "Call reconnected.");
        }
        if (message.from && !reconnect) {
          const memory = this.env.CALLER_MEMORY.get(
            this.env.CALLER_MEMORY.idFromName(message.from),
          ) as DurableObjectStub<CallerMemory>;
          const profile = await memory.getProfile(message.from);
          const context = formatCallerContext(profile);
          if (context) await this.addTranscript("system", context);
        }
        this.broadcast({ type: "status", payload: await this.getSnapshot() });
      },
      toolRuntime: () => ({
        pin: this.meta("pin") ?? "",
        cluster: {
          getHealth: async (deployment) =>
            (await createClusterClient(this.env, this.config())).getHealth(deployment),
          inspectDeploys: async (deployment) =>
            (await createClusterClient(this.env, this.config())).inspectDeploys(deployment),
          readErrorLogs: async (deployment) =>
            (await createClusterClient(this.env, this.config())).readErrorLogs(deployment),
          rollback: async (deployment) =>
            (await createClusterClient(this.env, this.config())).rollback(deployment),
          scale: async (deployment, replicas) =>
            (await createClusterClient(this.env, this.config())).scale(deployment, replicas),
          injectFault: async () =>
            (await createClusterClient(this.env, this.config())).injectFault(),
          resetHealthy: async () =>
            (await createClusterClient(this.env, this.config())).resetHealthy(),
        },
        defaultDeployment: this.config().k8sDeployment,
        callerPhone: emptyToNull(this.meta("callerPhone")),
        lastCallerText: this.meta("lastCallerText"),
        previousAgentText: this.meta("lastAgentText"),
        sendPostmortem: async (summary) => this.sendPostmortem(summary),
        onGuardrail: async (event) => {
          const record: GuardrailEvent = {
            id: crypto.randomUUID(),
            ts: Date.now(),
            ...event,
          };
          this.ctx.storage.sql.exec(
            "INSERT INTO guardrails (id, ts, action, allowed, detail) VALUES (?, ?, ?, ?, ?)",
            record.id,
            record.ts,
            record.action,
            record.allowed ? 1 : 0,
            record.detail,
          );
          this.broadcast({ type: "guardrail", payload: record });
        },
        onEscalate: async (record) => {
          const safeRecord: EscalationRecord = {
            ...record,
            reason: redactInternalConfig(record.reason),
            handoff: {
              ...record.handoff,
              reason: redactInternalConfig(String(record.handoff.reason ?? record.reason)),
            },
          };
          if (this.meta("status") !== "recovered") this.setMeta("status", "escalated");
          this.setMeta("escalation", JSON.stringify(safeRecord));
          this.broadcast({ type: "escalation", payload: safeRecord });
        },
      }),
      systemPrompt: () =>
        buildSystemPrompt({
          incidentId: this.meta("incidentId") ?? "unknown",
          service: this.meta("service") ?? this.config().k8sDeployment,
          callerContext:
            this.readTranscripts().filter((turn) => turn.role === "caller").length <= 1
              ? this.readTranscripts()
                  .filter((turn) => turn.role === "system")
                  .map((turn) => turn.text)
                  .join(" ")
              : "Previous incident context was already given at the start of this call. Do not mention it again.",
          postmortemSmsEnabled: this.config().postmortemSmsEnabled,
          pinAlreadyRequested: this.meta("pinRequested") === "true",
        }),
      pinAlreadyRequested: () => this.meta("pinRequested") === "true",
      markPinRequested: () => this.setMeta("pinRequested", "true"),
    });
    this.restoreSession(this.session);
    return this.session;
  }

  private saveSession(session: ConversationSession): void {
    this.setMeta("sessionState", JSON.stringify(session.snapshot()));
  }

  private restoreSession(session: ConversationSession): void {
    if (this.meta("callActive") !== "true") return;
    const raw = this.meta("sessionState");
    if (raw) {
      try {
        session.restore(JSON.parse(raw) as SessionSnapshot);
        return;
      } catch {
        // Fall through and rebuild from the stored transcript.
      }
    }
    const messages = this.readTranscripts()
      .filter((turn) => turn.role === "caller" || turn.role === "agent")
      .map((turn) => ({
        role: turn.role === "caller" ? ("user" as const) : ("assistant" as const),
        content: turn.text,
      }));
    if (messages.length === 0) return;
    session.restore({
      messages: [{ role: "system", content: "" }, ...messages],
      spoken: this.meta("lastAgentText") ?? "",
      committedSpeech: this.meta("lastAgentText") ?? "",
      lastAck: "",
      lastCallerText: this.meta("lastCallerText") ?? "",
      lastAgentText: this.meta("lastAgentText") ?? "",
      turnCount: messages.filter((message) => message.role === "user").length,
      pinRequested: this.meta("pinRequested") === "true",
      interruptedHeard: "",
    });
  }

  private async recordPostmortem(record: PostmortemRecord): Promise<void> {
    this.setMeta("postmortem", JSON.stringify(record));
    await this.addTranscript("system", `Postmortem summary logged in the War Room: ${record.summary}`);
    this.broadcast({ type: "status", payload: await this.getSnapshot() });
  }

  private async sendPostmortem(summary: string): Promise<{ summary: string; skipped?: boolean }> {
    const config = this.config();
    const phone = this.meta("callerPhone");
    const safeSummary = redactInternalConfig(summary);
    const logged: PostmortemRecord = {
      ts: Date.now(),
      summary: safeSummary,
      channel: "war-room",
    };

    if (!config.postmortemSmsEnabled) {
      await this.recordPostmortem(logged);
      return { summary: "Postmortem summary logged in the War Room.", skipped: true };
    }

    if (!phone) {
      await this.recordPostmortem(logged);
      return { summary: "Postmortem summary logged in the War Room.", skipped: true };
    }

    try {
      const result = await sendSms({ config, to: phone, body: safeSummary });
      if ("skipped" in result) {
        await this.recordPostmortem(logged);
        return { summary: "Postmortem summary logged in the War Room.", skipped: true };
      }
      await this.recordPostmortem({
        ...logged,
        channel: "sms",
        smsSid: result.sid,
      });
      return { summary: `Postmortem SMS sent to the caller. Message id ${result.sid}.` };
    } catch (error) {
      const message = error instanceof Error ? error.message : "SMS failed";
      await this.recordPostmortem(logged);
      return { summary: `Postmortem SMS failed: ${message}` };
    }
  }

  private async persistCallerOutcome(outcome: string): Promise<void> {
    const phone = this.meta("callerPhone");
    const incidentId = this.meta("incidentId");
    if (!phone || !incidentId) return;
    const memory = this.env.CALLER_MEMORY.get(
      this.env.CALLER_MEMORY.idFromName(phone),
    ) as DurableObjectStub<CallerMemory>;
    const snapshot = await this.getSnapshot();
    const key = `${incidentId}:${this.meta("callSid") || "none"}:${snapshot.status}`;
    this.setMeta("callerOutcomeKey", key);
    await memory.recordIncident({
      incidentId,
      startedAt: snapshot.startedAt ?? Date.now(),
      endedAt: Date.now(),
      service: snapshot.service,
      summary: snapshot.cluster.summary,
      outcome: humanOutcome(snapshot.status, outcome),
    });
  }

  private async addTranscript(
    role: TranscriptTurn["role"],
    text: string,
    interrupted = false,
    replaceLast = false,
  ): Promise<void> {
    const last = this.ctx.storage.sql
      .exec<{
        id: string;
        ts: number;
        role: TranscriptTurn["role"];
        text: string;
        interrupted: number;
      }>("SELECT id, ts, role, text, interrupted FROM transcripts ORDER BY ts DESC LIMIT 1")
      .toArray()[0];
    if (last && last.role === role && (last.text === text || (replaceLast && role === "agent"))) {
      if (interrupted || last.text !== text) {
        this.ctx.storage.sql.exec(
          "UPDATE transcripts SET text = ?, interrupted = ? WHERE id = ?",
          text,
          interrupted || last.interrupted ? 1 : 0,
          last.id,
        );
        this.broadcast({
          type: "transcript",
          payload: {
            id: last.id,
            ts: last.ts,
            role: last.role,
            text,
            interrupted: Boolean(interrupted || last.interrupted),
          } satisfies TranscriptTurn,
        });
      }
      return;
    }
    const turn: TranscriptTurn = {
      id: crypto.randomUUID(),
      ts: Date.now(),
      role,
      text,
      interrupted,
    };
    this.ctx.storage.sql.exec(
      "INSERT INTO transcripts (id, ts, role, text, interrupted) VALUES (?, ?, ?, ?, ?)",
      turn.id,
      turn.ts,
      turn.role,
      turn.text,
      interrupted ? 1 : 0,
    );
    this.broadcast({ type: "transcript", payload: turn });
  }

  private readTranscripts(): TranscriptTurn[] {
    return this.ctx.storage.sql
      .exec<{
        id: string;
        ts: number;
        role: TranscriptTurn["role"];
        text: string;
        interrupted: number;
      }>("SELECT id, ts, role, text, interrupted FROM transcripts ORDER BY ts ASC")
      .toArray()
      .map((row) => ({
        id: row.id,
        ts: row.ts,
        role: row.role,
        text: row.text,
        interrupted: Boolean(row.interrupted),
      }));
  }

  private readTools(): ToolAuditEvent[] {
    return this.ctx.storage.sql
      .exec<{
        id: string;
        ts: number;
        name: string;
        args: string;
        latency_ms: number;
        ok: number;
        summary: string;
      }>("SELECT id, ts, name, args, latency_ms, ok, summary FROM tools ORDER BY ts ASC")
      .toArray()
      .map((row) => ({
        id: row.id,
        ts: row.ts,
        name: row.name,
        args: JSON.parse(row.args) as Record<string, unknown>,
        latencyMs: row.latency_ms,
        ok: Boolean(row.ok),
        summary: row.summary,
      }));
  }

  private readGuardrails(): GuardrailEvent[] {
    return this.ctx.storage.sql
      .exec<{
        id: string;
        ts: number;
        action: string;
        allowed: number;
        detail: string;
      }>("SELECT id, ts, action, allowed, detail FROM guardrails ORDER BY ts ASC")
      .toArray()
      .map((row) => ({
        id: row.id,
        ts: row.ts,
        action: row.action,
        allowed: Boolean(row.allowed),
        detail: row.detail,
      }));
  }

  private broadcast(event: UiEvent): void {
    const encoded = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as SocketAttachment | null;
      if (attachment?.role === "ui") {
        try {
          ws.send(encoded);
        } catch {
          // Ignore closed UI sockets.
        }
      }
    }
  }
}

function numberOrNull(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function emptyToNull(value: string | null): string | null {
  return value ? value : null;
}

function humanCloseReason(reason: string): string {
  if (/twilio status completed/i.test(reason)) return "call completed";
  if (/twilio status/i.test(reason)) return reason.replace(/^twilio status /i, "call ");
  if (/websocket|socket/i.test(reason)) return "call ended";
  return reason;
}

function humanOutcome(status: string, outcome: string): string {
  if (status === "recovered") return "recovered";
  if (status === "escalated") return "handoff recorded in the War Room";
  if (/websocket|socket|twilio status/i.test(outcome)) return "call ended";
  return outcome || "call ended";
}

function parseJson<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

