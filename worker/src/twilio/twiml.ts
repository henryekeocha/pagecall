import type { AppConfig } from "../config";

export const CONVERSATION_HINTS = [
  "checkout-api",
  "checkout API",
  "CrashLoopBackOff",
  "crash looping",
  "crash loop",
  "error logs",
  "rollback",
  "replicas",
  "revision",
  "Kubernetes",
  "confirmation PIN",
  "SEV1",
  "postmortem",
].join(",");

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function websocketUrl(publicBaseUrl: string, incidentId: string): string {
  const base = publicBaseUrl.replace(/\/$/, "");
  const wsBase = base.replace(/^http/, "ws");
  return `${wsBase}/ws/call/${encodeURIComponent(incidentId)}`;
}

export function buildConversationRelayTwiml(options: {
  config: AppConfig;
  incidentId: string;
  greeting: string;
}): string {
  const { config, incidentId, greeting } = options;
  const url = websocketUrl(config.publicBaseUrl, incidentId);
  const attrs: string[] = [
    `url="${xmlEscape(url)}"`,
    `welcomeGreeting="${xmlEscape(greeting)}"`,
    `welcomeGreetingInterruptible="dtmf"`,
    `interruptible="any"`,
    `interruptSensitivity="high"`,
    `reportInputDuringAgentSpeech="any"`,
    `dtmfDetection="true"`,
    `language="en-US"`,
    `transcriptionProvider="Deepgram"`,
    `speechModel="flux"`,
    `eotThreshold="0.8"`,
    `deepgramSmartFormat="true"`,
    `hints="${xmlEscape(CONVERSATION_HINTS)}"`,
    `ignoreBackchannel="true"`,
    `echoPromptFiltering="true"`,
    `applicationReconnect="true"`,
  ];
  if (config.ttsProvider) attrs.push(`ttsProvider="${xmlEscape(config.ttsProvider)}"`);
  if (config.ttsVoice) attrs.push(`voice="${xmlEscape(config.ttsVoice)}"`);

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect action="${xmlEscape(config.publicBaseUrl)}/twilio/status">
    <ConversationRelay ${attrs.join(" ")}>
      <Parameter name="incidentId" value="${xmlEscape(incidentId)}" />
    </ConversationRelay>
  </Connect>
</Response>`;
}

export function twimlResponse(twiml: string, status = 200): Response {
  return new Response(twiml, {
    status,
    headers: {
      "Content-Type": "text/xml; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
