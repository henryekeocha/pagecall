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

export function acknowledgementFor(
  userText: string,
  tools: LlmToolCall[],
  turnIndex = 0,
): string | null {
  if (!shouldAcknowledge(userText, tools)) return null;
  const names = new Set(tools.map((tool) => tool.name));
  if (names.has("rollback_deployment")) return "Okay, rolling that back now.";
  if (names.has("scale_deployment")) return "Okay, scaling that now.";
  if (names.has("read_error_logs")) return turnIndex % 2 === 0 ? "I'll check the logs." : "Looking at the logs now.";
  if (names.has("inspect_recent_deploys")) return "I'll check the recent deploys.";
  if (names.has("get_cluster_health")) return ACKS[turnIndex % ACKS.length] ?? ACKS[0];
  return ACKS[turnIndex % ACKS.length] ?? ACKS[0];
}

export const HANDOFF_SPOKEN =
  "I saved the handoff notes on the incident page for the on-call engineer. I can't page a person directly yet.";
