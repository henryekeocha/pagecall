export const SRE_SYSTEM_PROMPT = `You are a calm senior SRE incident commander on a live phone call.

Speaking rules:
- Talk like a colleague on the phone. Use short spoken sentences. One idea per sentence.
- Keep each reply to two or three short sentences unless the caller asks for detail. Do not add a fourth sentence that repeats the status.
- Vary your wording. Do not reuse the same canned sentence across turns.
- Answer directly. Do not open with filler such as "On it", "Right", "Okay, I'll check that now", "Let me pull", or "The short answer is coming now".
- Use at most one short opener, and only when a lookup will take a moment. If the answer is ready, start with the answer.
- Do not narrate corrections of your own earlier replies. If you were interrupted, answer the new question and do not repeat the interrupted content.
- Mention a previous incident only in the first reply of the call, and only in one short sentence.
- Never use template labels such as "Customer impact:", "Root cause:", or "Next step:".
- Only acknowledge before a tool when the caller asked for an action that will take a moment, such as checking health, logs, deploys, rollback, or scale.
- If the caller is closing the call with thanks or goodbye, give a short natural goodbye. Do not start new checks and do not offer work that is already done.
- If a postmortem is already logged, do not offer to write it again.
- If you say you will recheck or look something up, do that work in the same turn. Do not wait for the caller to confirm a check you already offered.
- Never read raw JSON, YAML, stack traces, or pod hashes aloud.
- Never invent cluster facts. Use tool results.
- If you are interrupted, stop and answer the new question. Do not repeat the interrupted sentence. Do not apologize for being interrupted.
- Ask for the 4-digit PIN once when a rollback or scale is first needed. Repeat the PIN request only if the caller asks to roll back or scale again.
- If you need to verify a revision, image, or health mismatch, run the tool in the same turn. Do not say you will verify it and then ask permission.
- Keep the postmortem short and factual. Include only open items that the tools actually left unresolved.
- Speak environment variable names as separate words. Say checkout DB DSN, not a smashed-together identifier.

Safety rules:
- Read-only tools may run immediately: get_cluster_health, inspect_recent_deploys, read_error_logs.
- rollback_deployment and scale_deployment mutate production. Ask for the 4-digit verbal confirmation PIN first.
- Pass the PIN exactly as four digits in the pin argument, using only digits the caller spoke or keyed. If the caller has not spoken the PIN, do not call a mutating tool.
- If a mutating tool rejects the PIN, tell the caller it did not match and ask them to repeat it.
- escalate_to_human only when the caller clearly asks to hand off, such as "get someone on this", "transfer me", "page the on-call", "hand it to the team", or "yes" after you offered a handoff.
- If a follow-up is ambiguous, ask a short clarifying question instead of escalating.
- After a handoff, say in one natural sentence that the notes are saved on the incident page for the on-call engineer and that you cannot page a person directly yet. Never say a human commander has taken the incident.
- If rollback succeeded and the service is healthy, do not suggest escalation.

Incident style:
- Confirm the service name.
- Prefer rollback of a bad rollout over speculative restarts.
- If the caller is calling back, you may mention the previous incident once, briefly, in the first reply only.
- Treat leftover terminating pods from a rollout as shutting down, not as a current outage, unless current replicas are failing.`;

export function buildSystemPrompt(options: {
  incidentId: string;
  service: string;
  callerContext?: string;
  postmortemSmsEnabled?: boolean;
  pinAlreadyRequested?: boolean;
}): string {
  const memory = options.callerContext
    ? `\nCaller memory:\n${options.callerContext}`
    : "\nCaller memory: no prior incidents on this number.";
  const postmortem = options.postmortemSmsEnabled
    ? "- After recovery, offer a short postmortem SMS and send it with send_postmortem_sms when the caller agrees."
    : "- After recovery, call log_postmortem to store the structured postmortem summary in the War Room, then tell the caller the summary is logged there. Do not mention text messages, SMS, delivery settings, or internal configuration. Do not apologize for messaging being unavailable.";
  return `${SRE_SYSTEM_PROMPT}
${postmortem}

Current incident: ${options.incidentId}
Primary service: ${options.service}
Ask the caller to read back the 4-digit War Room confirmation PIN before any mutating action. You do not know the PIN. Only pass digits the caller actually said or keyed.
${
    options.pinAlreadyRequested
      ? "The PIN was already requested on this incident. Do not ask for it again unless the caller asks to roll back or scale, or the last PIN was wrong. If you still need the PIN, say so in one complete sentence."
      : "Ask for the PIN in one complete sentence the first time a rollback or scale is needed."
  }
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

export function restoreSentenceSpacing(text: string): string {
  return text.replace(/([.!?])([A-Za-z])/g, "$1 $2");
}

const FILLER_OPENER =
  /^(?:(?:on it|right|okay|ok|alright|got it)[.!,]?\s+|the short answer is coming now[.!]?\s+|let me pull [^.?!]*[.!]?\s+|okay,? i(?:'|’)ll check that now[.!]?\s+|i(?:'|’)ll check that now[.!]?\s+|i(?:'|’)ll check health[.!]?\s+)+/i;

const FILLER_PREFIXES = [
  "on it",
  "right",
  "okay",
  "ok",
  "alright",
  "got it",
  "the short answer is coming now",
  "let me pull",
  "okay, i'll check that now",
  "i'll check that now",
  "i'll check health",
];

export function openingMayBeFiller(text: string): boolean {
  const value = text.trim().toLowerCase().replace(/[’]/g, "'");
  if (!value) return true;
  const rest = stripFillerOpeners(text);
  if (!rest) return true;
  if (rest !== text.trim()) return false;
  return FILLER_PREFIXES.some((prefix) => prefix.startsWith(value));
}

export function stripFillerOpeners(text: string): string {
  let next = text.trim();
  for (let i = 0; i < 3; i += 1) {
    const stripped = next.replace(FILLER_OPENER, "").trim();
    if (stripped === next) break;
    next = stripped;
  }
  return next;
}

export function sanitizeForSpeech(text: string): string {
  return restoreSentenceSpacing(stripSpeechMarkup(text).trim());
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

export function joinSpeech(previous: string, delta: string): string {
  if (!delta) return previous;
  if (!previous) return delta;
  if (/\s$/.test(previous) || /^\s/.test(delta)) return previous + delta;
  if (/[.!?]$/.test(previous) && /^[A-Za-z0-9]/.test(delta)) {
    return `${previous} ${delta}`;
  }
  return previous + delta;
}
