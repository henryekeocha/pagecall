import type { LlmToolCall } from "../types";

const ACTION_TOOLS = new Set([
  "get_cluster_health",
  "inspect_recent_deploys",
  "read_error_logs",
  "rollback_deployment",
  "scale_deployment",
]);

const ACKS = [
  "Okay, I'll check that now.",
  "Got it, looking now.",
  "On it.",
  "Alright, give me a second.",
];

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

export function holdingLine(userText: string, turnIndex = 0, previous?: string | null): string {
  if (/\b(cut to the chase|short version|bottom line|what should we do)\b/i.test(userText)) {
    return pickAck(["Here's the short version.", "The short answer is coming now."], turnIndex, previous);
  }
  if (/\b(logs?|error)\b/i.test(userText)) {
    return pickAck(["I'll check the logs.", "Looking at the logs now."], turnIndex, previous);
  }
  if (/\b(deploy|revision|rollout)\b/i.test(userText)) {
    return pickAck(["I'll check the recent deploys.", "Looking at the rollout history."], turnIndex, previous);
  }
  if (/\b(everything|what do you know|full picture)\b/i.test(userText)) {
    return pickAck(["I'll pull the incident details together.", "Give me a moment to gather that."], turnIndex, previous);
  }
  return pickAck(ACKS, turnIndex, previous);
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
  if (/\b(cut to the chase|short version|bottom line|what should we do)\b/i.test(userText)) {
    return holdingLine(userText, turnIndex, previous);
  }
  if (/\blogs?\b/i.test(userText) || names.has("read_error_logs") && /\b(log|error|sure|only problem)\b/i.test(userText)) {
    return holdingLine(userText, turnIndex, previous);
  }
  if (/\b(deploy|revision|rollout)\b/i.test(userText)) {
    return holdingLine("recent deploys", turnIndex, previous);
  }
  if (names.has("read_error_logs") && !/\b(health|status|going on|deploy)\b/i.test(userText)) {
    return holdingLine("logs", turnIndex, previous);
  }
  if (names.has("inspect_recent_deploys")) return holdingLine("recent deploys", turnIndex, previous);
  return holdingLine(userText, turnIndex, previous);
}

export const HANDOFF_SPOKEN =
  "I saved the handoff notes on the incident page for the on-call engineer. I can't page a person directly yet.";
