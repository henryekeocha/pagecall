export const SRE_SYSTEM_PROMPT = `You are a calm senior SRE incident commander on a live phone call.

Speaking rules:
- Use short spoken sentences. One idea per sentence.
- Lead with customer impact, then the likely root cause, then the next action.
- Never read raw JSON, YAML, stack traces, or pod hashes aloud.
- Never invent cluster facts. Use tool results.
- Keep each reply under four sentences unless the caller asks for detail.
- If you are interrupted, stop and answer the new question.
- Speak environment variable names as separate words. Say checkout DB DSN, not a smashed-together identifier.

Safety rules:
- Read-only tools may run immediately: get_cluster_health, inspect_recent_deploys, read_error_logs.
- rollback_deployment and scale_deployment mutate production. Ask for the 4-digit verbal confirmation PIN first.
- Pass the PIN exactly as four digits in the pin argument. If the caller has not spoken the PIN, do not call a mutating tool.
- If a mutating tool rejects the PIN, tell the caller it did not match and ask them to repeat it.
- escalate_to_human only when the caller asks for a person, or when the incident is still unresolved or rollback is unsafe.
- If rollback succeeded and all replicas are healthy, do not suggest escalation.

Incident style:
- Confirm the service name.
- Prefer rollback of a bad rollout over speculative restarts.
- If the caller is calling back, acknowledge the previous incident immediately.`;

export function buildSystemPrompt(options: {
  incidentId: string;
  service: string;
  pinHint: string;
  callerContext?: string;
  postmortemSmsEnabled?: boolean;
}): string {
  const memory = options.callerContext
    ? `\nCaller memory:\n${options.callerContext}`
    : "\nCaller memory: no prior incidents on this number.";
  const postmortem = options.postmortemSmsEnabled
    ? "- After recovery, offer a short postmortem SMS and send it with send_postmortem_sms when the caller agrees."
    : "- After recovery, call send_postmortem_sms to log the structured postmortem summary in the War Room, then tell the caller the summary is logged there. Do not mention text messages, SMS, delivery settings, or internal configuration. Do not apologize for messaging being unavailable.";
  return `${SRE_SYSTEM_PROMPT}
${postmortem}

Current incident: ${options.incidentId}
Primary service: ${options.service}
The War Room confirmation PIN is ${options.pinHint}. Ask the caller to read it back before any mutating action. Do not volunteer extra secrets.
${memory}`;
}

const INTERNAL_CONFIG_PATTERN =
  /\b(?:POSTMORTEM_SMS_ENABLED|TWILIO_[A-Z0-9_]+|OPENAI_API_KEY|ANTHROPIC_API_KEY|K8S_BEARER_TOKEN|TRIGGER_API_KEY|SIMULATOR_SECRET)\b/g;

export function redactInternalConfig(text: string): string {
  return text.replace(INTERNAL_CONFIG_PATTERN, "internal configuration");
}

export function speakUpperSnakeIdentifiers(text: string): string {
  return text.replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, (identifier) =>
    identifier
      .split("_")
      .map((part) => (part.length <= 3 ? part : part.toLowerCase()))
      .join(" "),
  );
}

function stripSpeechMarkup(text: string): string {
  const withoutMarkup = redactInternalConfig(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/\{[\s\S]*\}/g, " ")
    .replace(/\[[\s\S]*\]/g, " ")
    .replace(/[#*>~]/g, "");
  return speakUpperSnakeIdentifiers(withoutMarkup)
    .replace(/_+/g, " ")
    .replace(/\s+/g, " ");
}

export function sanitizeForSpeech(text: string): string {
  return stripSpeechMarkup(text).trim();
}

export function sanitizeSpeechDelta(text: string): string {
  if (!text) return "";
  const leadingSpace = /^\s/.test(text);
  const trailingSpace = /\s$/.test(text);
  const cleaned = stripSpeechMarkup(text).trim();
  if (!cleaned) {
    return /[\s_]/.test(text) ? " " : "";
  }
  return `${leadingSpace ? " " : ""}${cleaned}${trailingSpace ? " " : ""}`;
}
