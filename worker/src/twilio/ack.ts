import type { LlmToolCall } from "../types";

const ACTION_TOOLS = new Set([
  "get_cluster_health",
  "inspect_recent_deploys",
  "read_error_logs",
  "rollback_deployment",
  "scale_deployment",
]);

export function isClosingRemark(text: string | null | undefined): boolean {
  if (!text) return false;
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return false;
  return /^(thank you|thanks|thank you alright thank you|thanks alright thanks|alright thank you|okay thank you|ok thank you|bye|goodbye|that s all|thats all)( thank you| thanks| alright| okay| ok)*$/.test(
    cleaned,
  );
}

export function offeredHandoff(text: string | null | undefined): boolean {
  if (!text) return false;
  return /\b(hand( this| it)? off|handoff|follow up with (a |the )?(person|team|on[- ]call)|want me to (hand|escalate|get someone)|should I (hand|escalate|get someone))\b/i.test(
    text,
  );
}

export function isAffirmative(text: string | null | undefined): boolean {
  if (!text) return false;
  return /^(yes|yeah|yep|please|do it|go ahead|sure|yes please)[\s.!,]*$/i.test(text.trim());
}

export function callerAskedForHuman(
  text: string | null | undefined,
  previousAgentText?: string | null,
): boolean {
  if (!text) return false;
  const value = text.toLowerCase();
  if (/\bescalat/.test(value)) return true;
  if (/\b(get someone|transfer me|page the on[- ]call|hand it to the team|hand this to the team)\b/.test(value)) {
    return true;
  }
  if (/\b(human|real person|a person|someone else|on[- ]call)\b/.test(value) && /\b(get|call|page|transfer|hand|want|need|talk|speak)\b/.test(value)) {
    return true;
  }
  if (/\b(talk|speak|transfer|hand)\b.{0,40}\b(person|human|engineer|commander|team)\b/.test(value)) {
    return true;
  }
  if (/\bhand (this|it|them) (off|over|to)\b/.test(value)) return true;
  if (isAffirmative(text) && offeredHandoff(previousAgentText)) return true;
  return false;
}

export function isAmbiguousHandoff(text: string | null | undefined): boolean {
  if (!text) return false;
  if (callerAskedForHuman(text)) return false;
  return /\b(follow[- ]?up|someone|person|team|on[- ]call|human)\b/i.test(text);
}

export function shouldAcknowledge(userText: string, tools: LlmToolCall[]): boolean {
  if (isClosingRemark(userText)) return false;
  return tools.some((tool) => ACTION_TOOLS.has(tool.name));
}

function pickAck(options: string[], turnIndex: number, previous?: string | null): string {
  const ordered = options.filter((line) => line !== previous);
  const pool = ordered.length > 0 ? ordered : options;
  return pool[turnIndex % pool.length] ?? pool[0] ?? "Okay.";
}

export function holdingLine(userText: string, turnIndex = 0, previous?: string | null): string | null {
  if (isClosingRemark(userText)) return null;
  if (/\b(postmortem|escalat|get someone|hand off|handoff)\b/i.test(userText)) return null;
  if (/\b(roll(?:\s+it|\s+that|\s+this)?\s*back|rollback)\b/i.test(userText)) return null;
  if (/\b(?:pin|confirmation)\b/i.test(userText) || /\b\d{4}\b/.test(userText)) {
    return pickAck(["Give me a second.", "I'm checking that PIN."], turnIndex, previous);
  }
  if (/\b(cut to the chase|short version|bottom line|what should we do)\b/i.test(userText)) {
    return null;
  }
  if (/\b(error logs?|air logs?|check the logs|look at the logs|logs)\b/i.test(userText) && !/\bpostmortem\b/i.test(userText)) {
    return pickAck(["Give me a second on the logs.", "I'm checking the error logs."], turnIndex, previous);
  }
  if (/\b(deploy|revision|rollout)\b/i.test(userText)) {
    return pickAck(["Give me a second on the rollout.", "I'm checking the recent deploys."], turnIndex, previous);
  }
  if (/\b(everything|what do you know|full picture)\b/i.test(userText)) {
    return pickAck(["Give me a moment.", "I'm pulling that together."], turnIndex, previous);
  }
  if (/\b(health|status|going on|recheck)\b/i.test(userText)) {
    return pickAck(["Give me a second.", "I'm checking the service."], turnIndex, previous);
  }
  return null;
}

export function acknowledgementFor(
  userText: string,
  tools: LlmToolCall[],
  turnIndex = 0,
  previous?: string | null,
): string | null {
  if (!shouldAcknowledge(userText, tools)) return null;
  const names = new Set(tools.map((tool) => tool.name));
  if (names.has("rollback_deployment")) return "Okay, rolling that back now.";
  if (names.has("scale_deployment")) return "Okay, scaling that now.";
  if (names.has("read_error_logs") && /\b(logs?|errors?)\b/i.test(userText) && !/\bpostmortem\b/i.test(userText)) {
    return holdingLine("check the logs", turnIndex, previous);
  }
  if (names.has("inspect_recent_deploys") && /\b(deploy|revision|rollout|everything)\b/i.test(userText)) {
    return holdingLine("recent deploys", turnIndex, previous);
  }
  if (names.has("get_cluster_health") && /\b(health|status|going on|recheck|checkout)\b/i.test(userText)) {
    return holdingLine("check health", turnIndex, previous);
  }
  return null;
}

export const HANDOFF_SPOKEN =
  "I saved the handoff notes on the incident page for the on-call engineer. I can't page a person directly yet.";
