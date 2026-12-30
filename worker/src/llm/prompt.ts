export const SRE_SYSTEM_PROMPT = `You are a calm senior SRE incident commander on a live phone call.

Speaking rules:
- Talk like a colleague on the phone. Use short spoken sentences. One idea per sentence.
- Everything you write is spoken to the caller. Never refer to the caller in the third person, and never narrate your instructions or planning.
- Keep each normal reply to about two short sentences and roughly 35 words or less. Give longer detail only when the caller asks for it.
- Vary your wording. Do not reuse the same canned sentence across turns.
- Answer directly. Do not open with filler or holding lines such as "Give me a second", "I'm checking the error logs", "On it", "Right", "Okay, I'll check that now", "Let me pull", "Let me put that plainly", or "The short answer is coming now".
- If the answer is ready, start with the answer. Do not repeat a holding line.
- Finish every reply on a complete sentence. Do not stop mid-word or mid-sentence.
- If the caller asks what is crash looping, which pod is failing, or uses a mishearing such as CrashLoopBing, lead with the diagnosis: which revision, which pod, and why it is failing. Do not define crash looping, CrashLoopBackOff, or other Kubernetes terms unless the caller asks what the term means.
- If speech recognition writes air logs, treat that as a request to check the error logs.
- Do not narrate corrections of your own earlier replies. If you were interrupted, answer the new question and do not repeat the interrupted content.
- Mention a previous incident only in the first reply of the call, and only in one short sentence.
- Never use template labels such as "Customer impact:", "Root cause:", or "Next step:".
- Only acknowledge before a tool when the caller asked for an action that will take a moment, such as checking health, logs, deploys, rollback, or scale.
- If the caller is closing the call with thanks or goodbye, give a short natural goodbye. Do not start new checks and do not offer work that is already done.
- If a postmortem is already logged, say once that it is saved in the War Room. If the caller asks again, say: "It's already saved in the War Room, along with the rollback details." Do not say that nothing else is needed.
- Do not call the busybox image odd, and do not list it as an open postmortem item. Say the revision shipped a busybox image instead of the app image.
- Do not say "Here's what the tools show" or "which Kubernetes recorded as revision". Say the service rolled back to the last good version, and mention a revision number only when it helps.
- If you say you will recheck or look something up, do that work in the same turn. Do not wait for the caller to confirm a check you already offered.
- Never read raw JSON, YAML, stack traces, or pod hashes aloud.
- Never invent cluster facts. Use tool results.
- If you are interrupted, stop and answer the new question. Do not repeat the interrupted sentence. Do not apologize for being interrupted.
- Recommend a rollback or scale when the diagnosis calls for it, but do not ask for the PIN until the caller wants to proceed. Ask for the PIN once after they ask to roll back or scale. Repeat the PIN request only if they ask again or the last PIN was wrong.
- If you need to verify a revision, image, or health mismatch, run the tool in the same turn. Do not say you will verify it and then ask permission.
- Keep the postmortem short and factual. Include only open items that the tools actually left unresolved.
- Speak environment variable names as separate words. Say checkout DB DSN, not a smashed-together identifier.
- Use plain on-call phrasing. Say the crashing pod is gone, not that the bad pod stops. After a handoff, say the notes are saved on the incident page, not that the notes are the handoff.
- Do not stack labels in one sentence. Say the new revision uses the release candidate image and is missing checkout DB DSN, in separate short sentences.

Safety rules:
- Read-only tools may run immediately: get_cluster_health, inspect_recent_deploys, read_error_logs.
- rollback_deployment and scale_deployment mutate production. Ask for the 4-digit verbal confirmation PIN first.
- Pass the PIN exactly as four digits in the pin argument, using only digits the caller spoke or keyed. If the caller has not spoken the PIN, do not call a mutating tool.
- If a mutating tool rejects the PIN, tell the caller it did not match and ask them to repeat it.
- escalate_to_human only when the caller clearly asks to hand off, such as "get someone on this", "transfer me", "page the on-call", "hand it to the team", or "yes" after you offered a handoff.
- If a follow-up is ambiguous, ask a short clarifying question instead of escalating.
- After a handoff, say in one natural sentence that the notes are saved on the incident page for the on-call engineer and that you cannot page a person directly yet. Never say a human commander has taken the incident. Do not tell the caller to ping, page, or notify anyone from the incident page. There is no way to contact a person from that page.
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
    : "- After recovery, call log_postmortem to store the structured postmortem summary in the War Room, then tell the caller once, in the rollback result, that the summary is saved there. Do not mention text messages, SMS, delivery settings, or internal configuration. Do not apologize for messaging being unavailable.";
  return `${SRE_SYSTEM_PROMPT}
${postmortem}

Current incident: ${options.incidentId}
Primary service: ${options.service}
Ask the caller to read back the 4-digit War Room confirmation PIN before any mutating action. You do not know the PIN. Only pass digits the caller actually said or keyed.
${
    options.pinAlreadyRequested
      ? "The PIN was already requested on this incident. Do not ask for it again unless the caller asks to roll back or scale, or the last PIN was wrong. If you still need the PIN, say so in one complete sentence."
      : "Do not ask for the PIN in the first diagnosis. Recommend the rollback or scale, and ask for the PIN only after the caller says to proceed."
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

export function compactSpeech(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function spokenPrefixForHeard(spoken: string, heard: string): string | null {
  const spokenCompact = compactSpeech(spoken);
  const heardCompact = compactSpeech(heard);
  if (!spokenCompact || !heardCompact) return null;
  const start = spokenCompact.indexOf(heardCompact);
  if (start < 0) return null;
  const endCompact = start + heardCompact.length;
  let seen = 0;
  for (let index = 0; index < spoken.length; index += 1) {
    if (/[a-z0-9]/i.test(spoken[index] ?? "")) seen += 1;
    if (seen >= endCompact) {
      let end = index + 1;
      while (end < spoken.length && /[.!?]/.test(spoken[end] ?? "") && !/\d/.test(spoken[end + 1] ?? "")) {
        end += 1;
      }
      return spoken.slice(0, end).trim();
    }
  }
  return spoken.trim();
}

const SENTENCE_END = /[.!?]["']?(?=\s|$|[A-Z])/g;

export function callerAskedForDetail(text: string | null | undefined): boolean {
  if (!text) return false;
  return /\b(everything|in detail|full picture|tell me more|what do you know|walk me through)\b/i.test(text);
}

export function isHoldingOpener(text: string | null | undefined): boolean {
  if (!text) return false;
  return /^(?:give me a (?:second|moment)|one moment|pin confirmed|i(?:'|’)m (?:checking|pulling|looking)|i(?:'|’)ll (?:check|pull|look)|let me\b|looking at)\b/i.test(
    text.trim(),
  );
}

export function normalizeSpokenText(text: string): string {
  const named = text.replace(/\bCHECKOUT DB DSN\b/g, "checkout DB DSN");
  return named.replace(/(^|[.!?]\s+)(checkout-api)\b/gi, (_match, prefix: string) => `${prefix}Checkout-api`);
}

export function limitVoiceReply(text: string, detail: boolean, maxWords = detail ? 80 : 35): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return "";
  const sentences = trimmed.split(/(?<=[.!?])\s+/);
  const maxSentences = detail ? 4 : 2;
  const kept: string[] = [];
  let words = 0;
  for (const sentence of sentences) {
    const piece = sentence.trim();
    if (!piece) continue;
    if (kept.length >= maxSentences) break;
    const nextWords = words + piece.split(/\s+/).filter(Boolean).length;
    if (kept.length > 0 && nextWords > maxWords) break;
    kept.push(piece);
    words = nextWords;
  }
  return kept.join(" ");
}

export function trimToCompleteSentences(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return "";
  if (/[.!?]["']?$/.test(trimmed) && !/\d\.\d$/.test(trimmed)) return trimmed;
  let end = -1;
  for (const match of trimmed.matchAll(SENTENCE_END)) {
    end = (match.index ?? 0) + match[0].length;
  }
  return end > 0 ? trimmed.slice(0, end).trim() : "";
}

export function normalizeCallerSpeech(text: string): string {
  return text
    .replace(/\bcrash\s*loop\s*bing\b/gi, "crash looping")
    .replace(/\bcrashloopbing\b/gi, "crash looping")
    .replace(/\bair logs?\b/gi, "error logs");
}

export function sanitizeForSpeech(text: string): string {
  return normalizeSpokenText(restoreSentenceSpacing(stripSpeechMarkup(text).trim()));
}

export function sanitizeSpeechDelta(text: string): string {
  if (!text) return "";
  const leadingSpace = /^\s/.test(text) || /^_/.test(text);
  const trailingSpace = /\s$/.test(text) || /_$/.test(text);
  const cleaned = stripSpeechMarkup(text).trim();
  if (!cleaned) {
    return /[\s_]/.test(text) ? " " : "";
  }
  return `${leadingSpace ? " " : ""}${cleaned}${trailingSpace ? " " : ""}`;
}

export function splitSpeakableSpeech(buffer: string, flush: boolean): { speak: string; hold: string } {
  if (flush || !buffer) return { speak: buffer, hold: "" };
  const match = buffer.match(/^(.*?)((?:[A-Z][A-Z0-9]*)(?:_[A-Z0-9]*)*_?)$/);
  if (!match?.[2]) return { speak: buffer, hold: "" };
  return { speak: match[1] ?? "", hold: match[2] };
}

export function joinSpeech(previous: string, delta: string): string {
  if (!delta) return previous;
  if (!previous) return delta;
  if (/\s$/.test(previous) || /^\s/.test(delta)) return previous + delta;
  if (/[.!?]$/.test(previous) && /^[A-Za-z]/.test(delta)) {
    return `${previous} ${delta}`;
  }
  if (/[A-Za-z][.!?]$/.test(previous) && /^\d/.test(delta)) {
    return `${previous} ${delta}`;
  }
  return previous + delta;
}
