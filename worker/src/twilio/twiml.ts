import type { AppConfig } from "../config";

export const CONVERSATION_HINTS = [
  "checkout-api",
  "checkout API",
  "CrashLoop",
  "CrashLoopBackOff",
  "crash looping",
  "rollback",
  "roll back",
  "replicas",
  "revision",
  "Kubernetes",
  "confirmation PIN",
  "War Room",
  "SEV1",
  "postmortem",
  "cut to the chase",
  "DSN",
  "nginx",
  "busybox",
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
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
    `welcomeGreetingInterruptible="any"`,
    `interruptible="true"`,
    `interruptSensitivity="medium"`,
    `dtmfDetection="true"`,
    `language="en-US"`,
    `transcriptionProvider="Deepgram"`,
    `speechModel="flux"`,
    `eotThreshold="0.75"`,
    `speechTimeout="3500"`,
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
