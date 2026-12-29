import { loadConfig } from "./config";
import { CallerMemory } from "./durable/caller-memory";
import { ControlPlane } from "./durable/control-plane";
import { IncidentRoom } from "./durable/incident-room";
import type { Env } from "./env";
import { clientIp, corsPreflight, json, readJson } from "./http";
import { createClusterClient } from "./k8s/factory";
import { createHealthySandbox, sandboxDeploys, sandboxHealth } from "./k8s/sandbox";
import { isAllowlisted, normalizePhone } from "./security/phone";
import { randomDigits, randomId, timingSafeEqual } from "./security/timing";
import { placeOutboundCall, sendSms, twilioConfigured } from "./twilio/rest";
import {
  formDataToParams,
  validateTwilioSignature,
  validateTwilioSignatureWithFallback,
  websocketSignatureUrls,
} from "./twilio/signature";
import { buildConversationRelayTwiml, twimlResponse } from "./twilio/twiml";
import type { IncidentSnapshot } from "./types";

export { CallerMemory, ControlPlane, IncidentRoom };

function control(env: Env) {
  return env.CONTROL_PLANE.get(env.CONTROL_PLANE.idFromName("control")) as DurableObjectStub<ControlPlane>;
}

function room(env: Env, incidentId: string) {
  return env.INCIDENT_ROOM.get(env.INCIDENT_ROOM.idFromName(incidentId)) as DurableObjectStub<IncidentRoom>;
}

function authorized(request: Request, expected: string): boolean {
  if (!expected) return true;
  const bearer = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const header = request.headers.get("X-Trigger-Key") ?? "";
  return timingSafeEqual(bearer || header, expected);
}

async function requireTwilioSignature(
  request: Request,
  config: ReturnType<typeof loadConfig>,
  params: Record<string, string>,
): Promise<Response | null> {
  if (!config.twilioValidateSignature) return null;
  const ok = await validateTwilioSignature({
    authToken: config.twilioAuthToken,
    signature: request.headers.get("X-Twilio-Signature"),
    url: request.url,
    params,
  });
  if (!ok) return json({ error: "Invalid Twilio signature" }, 403);
  return null;
}

const IDLE_CACHE_MS = 8000;
const CURRENT_LIMIT_PER_MIN = 20;
const currentHits = new Map<string, number[]>();
let cachedIncidentId: { id: string | null; ts: number } | null = null;

function allowCurrentPoll(ip: string): boolean {
  const now = Date.now();
  const recent = (currentHits.get(ip) ?? []).filter((ts) => now - ts < 60_000);
  if (recent.length >= CURRENT_LIMIT_PER_MIN) {
    currentHits.set(ip, recent);
    return false;
  }
  recent.push(now);
  currentHits.set(ip, recent);
  return true;
}

async function currentIncidentId(env: Env): Promise<string | null> {
  if (cachedIncidentId && Date.now() - cachedIncidentId.ts < 5000) return cachedIncidentId.id;
  const id = await control(env).getCurrentIncidentId();
  cachedIncidentId = { id, ts: Date.now() };
  return id;
}

async function refreshIdleCluster(env: Env, request: Request): Promise<void> {
  const config = loadConfig(env, request.url);
  if (config.k8sMode !== "live") return;
  try {
    const cluster = await createClusterClient(env, config);
    const health = await cluster.getHealth();
    const deploys = await cluster.inspectDeploys();
    await control(env).setIdleClusterCache(health, deploys);
  } catch {
    // Keep the last idle cache if the cluster API is slow.
  }
}

async function idleSnapshot(env: Env, request: Request, ctx?: ExecutionContext): Promise<IncidentSnapshot> {
  const config = loadConfig(env, request.url);
  if (config.k8sMode === "live") {
    const cachedRaw = await control(env).getIdleClusterCache();
    const cached = cachedRaw
      ? (JSON.parse(cachedRaw) as {
          ts: number;
          cluster: IncidentSnapshot["cluster"];
          deploys: IncidentSnapshot["deploys"];
        })
      : null;
    if (!cached || Date.now() - cached.ts >= IDLE_CACHE_MS) {
      ctx?.waitUntil(refreshIdleCluster(env, request));
    }
    if (cached) {
      return emptySnapshot("live", cached.cluster, cached.deploys);
    }
    const health = sandboxHealth(createHealthySandbox(config.k8sNamespace, config.k8sDeployment));
    health.mode = "live";
    health.summary = "Cluster status is refreshing.";
    return emptySnapshot("live", health, {
      deployment: config.k8sDeployment,
      revisions: [],
      summary: "Rollout history is refreshing.",
    });
  }
  const sandbox = await control(env).getSandbox(config.k8sNamespace, config.k8sDeployment);
  return emptySnapshot("sandbox", sandboxHealth(sandbox), sandboxDeploys(sandbox));
}

function emptySnapshot(
  mode: IncidentSnapshot["k8sMode"],
  cluster: IncidentSnapshot["cluster"],
  deploys: IncidentSnapshot["deploys"],
): IncidentSnapshot {
  return {
    incidentId: "STANDBY",
    status: cluster.healthy ? "idle" : "investigating",
    severity: "SEV1",
    service: cluster.deployment,
    title: `${cluster.deployment} standby`,
    pin: "----",
    startedAt: null,
    recoveredAt: null,
    mttrMs: null,
    k8sMode: mode,
    callActive: false,
    callSid: null,
    callerPhone: null,
    transcripts: [],
    tools: [],
    guardrails: [],
    cluster,
    deploys,
    escalation: null,
    postmortem: null,
    spokenPreview: "",
  };
}

async function ensureIncident(
  env: Env,
  request: Request,
  options: { injectFault: boolean; title?: string },
): Promise<IncidentSnapshot> {
  const config = loadConfig(env, request.url);
  const cluster = await createClusterClient(env, config);
  if (options.injectFault) await cluster.injectFault();
  const incidentId = randomId("INC");
  const pin = randomDigits(4);
  const snapshot = await room(env, incidentId).initialize({
    incidentId,
    pin,
    service: config.k8sDeployment,
    title: options.title ?? `${config.k8sDeployment} SEV1`,
    injectFault: options.injectFault,
  });
  await control(env).setCurrentIncidentId(incidentId);
  cachedIncidentId = { id: incidentId, ts: Date.now() };
  return snapshot;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") return corsPreflight();
    const url = new URL(request.url);
    const config = loadConfig(env, request.url);

    try {
      if (url.pathname === "/health") {
        return json({
          ok: true,
          service: "pagecall",
          k8sMode: config.k8sMode,
          llm: config.openaiApiKey || config.anthropicApiKey ? "live" : "demo",
        });
      }

      if (url.pathname === "/api/config" && request.method === "GET") {
        return json({
          k8sMode: config.k8sMode,
          namespace: config.k8sNamespace,
          deployment: config.k8sDeployment,
          twilioConfigured: twilioConfigured(config),
          smsEnabled: config.postmortemSmsEnabled,
          maxCallDurationSec: config.maxCallDurationSec,
          llmProvider: config.openaiApiKey || config.anthropicApiKey ? config.llmProvider : "demo",
          signatureValidation: config.twilioValidateSignature,
        });
      }

      if (url.pathname === "/api/incidents/current" && request.method === "GET") {
        if (!allowCurrentPoll(clientIp(request))) {
          return json({ error: "War Room is unavailable. Retrying with backoff." }, 429);
        }
        const current = await currentIncidentId(env);
        if (!current) return json(await idleSnapshot(env, request, ctx));
        return json(await room(env, current).getSnapshot());
      }

      if (url.pathname === "/api/incidents/inject" && request.method === "POST") {
        if (!authorized(request, config.triggerApiKey)) return json({ error: "Unauthorized" }, 401);
        const limited = await control(env).checkRateLimit(
          `inject:${clientIp(request)}`,
          config.rateLimitTriggerPerHour,
        );
        if (!limited.allowed) {
          return json({ error: "Rate limit exceeded", retryAfterSec: limited.retryAfterSec }, 429);
        }
        const snapshot = await ensureIncident(env, request, { injectFault: true });
        return json(snapshot);
      }

      if (url.pathname === "/api/incidents/reset" && request.method === "POST") {
        if (!authorized(request, config.triggerApiKey)) return json({ error: "Unauthorized" }, 401);
        const cluster = await createClusterClient(env, config);
        await cluster.resetHealthy();
        const current = await control(env).getCurrentIncidentId();
        if (current) {
          await room(env, current).markRecovered("cluster reset to healthy");
          return json(await room(env, current).getSnapshot());
        }
        return json(await idleSnapshot(env, request, ctx));
      }

      if (url.pathname === "/api/incidents/trigger" && request.method === "POST") {
        if (!authorized(request, config.triggerApiKey)) return json({ error: "Unauthorized" }, 401);
        const limited = await control(env).checkRateLimit(
          `trigger:${clientIp(request)}`,
          config.rateLimitTriggerPerHour,
        );
        if (!limited.allowed) {
          return json({ error: "Rate limit exceeded", retryAfterSec: limited.retryAfterSec }, 429);
        }
        const body = await readJson<{
          phoneNumber?: string;
          placeCall?: boolean;
          injectFault?: boolean;
        }>(request).catch(() => ({
          phoneNumber: undefined,
          placeCall: false,
          injectFault: true,
        }));

        let phone: string | null = null;
        if (body.placeCall) {
          phone = normalizePhone(body.phoneNumber);
          if (!phone) return json({ error: "A valid phoneNumber is required to place a call." }, 400);
          if (!isAllowlisted(phone, config.allowedPhoneNumbers)) {
            return json({ error: "Phone number is not on the allowlist." }, 403);
          }
          const callLimit = await control(env).checkRateLimit(
            `call:${clientIp(request)}`,
            config.rateLimitCallsPerHour,
          );
          if (!callLimit.allowed) {
            return json({ error: "Call rate limit exceeded", retryAfterSec: callLimit.retryAfterSec }, 429);
          }
        }

        const currentId = await control(env).getCurrentIncidentId();
        const snapshot = currentId
          ? ((await room(env, currentId).getSnapshot()) as IncidentSnapshot)
          : await ensureIncident(env, request, { injectFault: body.injectFault !== false });
        if (currentId && body.injectFault !== false && snapshot.cluster.healthy) {
          const cluster = await createClusterClient(env, config);
          await cluster.injectFault();
          await room(env, currentId).markInvestigating("SEV1 fault injected on the current incident.");
        }

        let call: { sid: string } | { skipped: true; reason: string } | null = null;
        if (body.placeCall && phone) {
          if (!twilioConfigured(config) || !config.publicBaseUrl) {
            call = {
              skipped: true,
              reason: "Twilio credentials or PUBLIC_BASE_URL are not configured. Use the War Room simulator.",
            };
          } else {
            const incidentId = (await control(env).getCurrentIncidentId()) ?? snapshot.incidentId;
            call = await placeOutboundCall({
              config,
              to: phone,
              incidentId,
            });
          }
        }
        const latestId = (await control(env).getCurrentIncidentId()) ?? snapshot.incidentId;
        const latest =
          latestId === "STANDBY"
            ? snapshot
            : ((await room(env, latestId).getSnapshot()) as IncidentSnapshot);
        return json({ ...latest, call });
      }

      if (url.pathname === "/api/incidents/call" && request.method === "POST") {
        if (!authorized(request, config.triggerApiKey)) return json({ error: "Unauthorized" }, 401);
        const body = await readJson<{ phoneNumber?: string }>(request).catch(() => ({
          phoneNumber: undefined,
        }));
        const phone = normalizePhone(body.phoneNumber);
        if (!phone) return json({ error: "A valid phoneNumber is required to place a call." }, 400);
        if (!isAllowlisted(phone, config.allowedPhoneNumbers)) {
          return json({ error: "Phone number is not on the allowlist." }, 403);
        }
        const callLimit = await control(env).checkRateLimit(
          `call:${clientIp(request)}`,
          config.rateLimitCallsPerHour,
        );
        if (!callLimit.allowed) {
          return json({ error: "Call rate limit exceeded", retryAfterSec: callLimit.retryAfterSec }, 429);
        }
        let incidentId = await control(env).getCurrentIncidentId();
        if (!incidentId) {
          incidentId = (await ensureIncident(env, request, { injectFault: true })).incidentId;
        }
        if (!twilioConfigured(config) || !config.publicBaseUrl) {
          const current = (await room(env, incidentId).getSnapshot()) as IncidentSnapshot;
          return json({
            ...current,
            call: {
              skipped: true,
              reason: "Twilio credentials or PUBLIC_BASE_URL are not configured. Use the War Room simulator.",
            },
          });
        }
        const call = await placeOutboundCall({ config, to: phone, incidentId });
        const current = (await room(env, incidentId).getSnapshot()) as IncidentSnapshot;
        return json({ ...current, call });
      }

      if (url.pathname === "/twilio/inbound" && request.method === "POST") {
        const form = await request.formData();
        const params = formDataToParams(form);
        const denied = await requireTwilioSignature(request, config, params);
        if (denied) return denied;
        const incidentId =
          url.searchParams.get("incidentId") ||
          (await control(env).getCurrentIncidentId()) ||
          (await ensureIncident(env, request, { injectFault: false })).incidentId;
        const snapshot = (await room(env, incidentId).getSnapshot()) as IncidentSnapshot;
        const greeting =
          snapshot.status === "recovered" || snapshot.status === "escalated" || snapshot.status === "idle"
            ? "SRE commander on the line. How can I help?"
            : "SRE commander on the line. Tell me what you are seeing.";
        return twimlResponse(
          buildConversationRelayTwiml({
            config: { ...config, publicBaseUrl: config.publicBaseUrl || url.origin },
            incidentId,
            greeting,
          }),
        );
      }

      if (url.pathname === "/twilio/status" && request.method === "POST") {
        const form = await request.formData();
        const params = formDataToParams(form);
        const denied = await requireTwilioSignature(request, config, params);
        if (denied) return denied;
        const incidentId =
          url.searchParams.get("incidentId") ||
          (await control(env).getCurrentIncidentId());
        const callStatus = params.CallStatus || params.callStatus || "completed";
        if (incidentId && ["completed", "busy", "failed", "no-answer", "canceled"].includes(callStatus)) {
          await room(env, incidentId).closeCall(`twilio status ${callStatus}`);
          if (config.postmortemSmsEnabled && params.From) {
            const snapshot = (await room(env, incidentId).getSnapshot()) as IncidentSnapshot;
            await sendSms({
              config,
              to: params.To === config.twilioPhoneNumber ? params.From : params.From,
              body: `Postmortem ${snapshot.incidentId}: ${snapshot.cluster.summary} Status ${snapshot.status}.`,
            }).catch(() => undefined);
          }
        }
        return twimlResponse(`<?xml version="1.0" encoding="UTF-8"?><Response></Response>`);
      }

      const callMatch = url.pathname.match(/^\/ws\/(call|sim|ui)\/([^/]+)$/);
      if (callMatch) {
        if (request.headers.get("Upgrade") !== "websocket") {
          return json({ error: "Expected WebSocket upgrade" }, 426);
        }
        const kind = callMatch[1];
        const incidentId = decodeURIComponent(callMatch[2] ?? "");
        if (kind === "call" && config.twilioValidateSignature) {
          const ok = await validateTwilioSignatureWithFallback({
            authToken: config.twilioAuthToken,
            signature: request.headers.get("X-Twilio-Signature"),
            urls: websocketSignatureUrls(request.url),
            params: {},
          });
          if (!ok) return json({ error: "Invalid Twilio signature" }, 403);
        }
        if (kind === "sim" && config.simulatorSecret) {
          const provided =
            url.searchParams.get("secret") || request.headers.get("X-Simulator-Secret") || "";
          if (!timingSafeEqual(provided, config.simulatorSecret)) {
            return json({ error: "Invalid simulator secret" }, 403);
          }
        }
        return room(env, incidentId).fetch(request);
      }

      if (env.ASSETS) return env.ASSETS.fetch(request);
      return json({ error: "Not found" }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Internal error";
      console.error(JSON.stringify({ level: "error", message, path: url.pathname }));
      return json({ error: message }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
