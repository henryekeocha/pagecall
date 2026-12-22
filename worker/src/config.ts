import type { Env } from "./env";
import type { K8sMode } from "./types";

export interface AppConfig {
  publicBaseUrl: string;
  k8sMode: K8sMode;
  k8sNamespace: string;
  k8sDeployment: string;
  k8sApiUrl: string;
  k8sBearerToken: string;
  twilioValidateSignature: boolean;
  maxCallDurationSec: number;
  postmortemSmsEnabled: boolean;
  llmProvider: "auto" | "openai" | "anthropic" | "demo";
  llmModel: string;
  ttsProvider: string;
  ttsVoice: string;
  allowedPhoneNumbers: string[];
  rateLimitTriggerPerHour: number;
  rateLimitCallsPerHour: number;
  twilioAccountSid: string;
  twilioAuthToken: string;
  twilioPhoneNumber: string;
  openaiApiKey: string;
  anthropicApiKey: string;
  triggerApiKey: string;
  simulatorSecret: string;
}

function flag(value: string | undefined, fallback = false): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function int(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveK8sMode(env: Env): K8sMode {
  const explicit = (env.K8S_MODE ?? "").toLowerCase();
  if (explicit === "sandbox") return "sandbox";
  if (explicit === "live") return "live";
  return env.K8S_API_URL ? "live" : "sandbox";
}

export function loadConfig(env: Env, requestUrl?: string): AppConfig {
  const derivedBase = requestUrl ? new URL(requestUrl).origin : "";
  const providerRaw = (env.LLM_PROVIDER ?? "auto").toLowerCase();
  const llmProvider =
    providerRaw === "openai" ||
    providerRaw === "anthropic" ||
    providerRaw === "demo"
      ? providerRaw
      : "auto";

  return {
    publicBaseUrl: (env.PUBLIC_BASE_URL || derivedBase).replace(/\/$/, ""),
    k8sMode: resolveK8sMode(env),
    k8sNamespace: env.K8S_NAMESPACE || "incident-demo",
    k8sDeployment: env.K8S_DEPLOYMENT || "checkout-api",
    k8sApiUrl: (env.K8S_API_URL || "").replace(/\/$/, ""),
    k8sBearerToken: env.K8S_BEARER_TOKEN || "",
    twilioValidateSignature: flag(env.TWILIO_VALIDATE_SIGNATURE, false),
    maxCallDurationSec: int(env.MAX_CALL_DURATION_SEC, 300),
    postmortemSmsEnabled: flag(env.POSTMORTEM_SMS_ENABLED, false),
    llmProvider,
    llmModel: env.LLM_MODEL || "",
    ttsProvider: env.TTS_PROVIDER || "",
    ttsVoice: env.TTS_VOICE || "",
    allowedPhoneNumbers: (env.ALLOWED_PHONE_NUMBERS || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    rateLimitTriggerPerHour: int(env.RATE_LIMIT_TRIGGER_PER_HOUR, 12),
    rateLimitCallsPerHour: int(env.RATE_LIMIT_CALLS_PER_HOUR, 6),
    twilioAccountSid: env.TWILIO_ACCOUNT_SID || "",
    twilioAuthToken: env.TWILIO_AUTH_TOKEN || "",
    twilioPhoneNumber: env.TWILIO_PHONE_NUMBER || "",
    openaiApiKey: env.OPENAI_API_KEY || "",
    anthropicApiKey: env.ANTHROPIC_API_KEY || "",
    triggerApiKey: env.TRIGGER_API_KEY || "",
    simulatorSecret: env.SIMULATOR_SECRET || "",
  };
}

export function resolveLlmProvider(config: AppConfig): "openai" | "anthropic" | "demo" {
  if (config.llmProvider === "demo") return "demo";
  if (config.llmProvider === "openai") return "openai";
  if (config.llmProvider === "anthropic") return "anthropic";
  if (config.openaiApiKey) return "openai";
  if (config.anthropicApiKey) return "anthropic";
  return "demo";
}
