import type { LlmToolCall } from "../types";

export function acknowledgementFor(userText: string, tools: LlmToolCall[]): string {
  const names = new Set(tools.map((tool) => tool.name));
  if (names.has("rollback_deployment")) return "Okay, I'll roll that back now.";
  if (names.has("scale_deployment")) return "Okay, I'll scale that now.";
  if (names.has("read_error_logs")) return "Okay, I'll check the logs now.";
  if (names.has("inspect_recent_deploys")) return "Okay, I'll check the recent deploys now.";
  if (names.has("get_cluster_health")) return "Okay, I'll check health now.";
  if (names.has("escalate_to_human")) return "Got it. I'll record a War Room handoff.";
  if (names.has("log_postmortem") || names.has("send_postmortem_sms")) {
    return "Okay, I'll log the postmortem now.";
  }
  if (/\b(check|look|see|confirm|why|what|how)\b/i.test(userText)) {
    return "Okay, I'll check that now.";
  }
  return "Got it.";
}

export function callerAskedForHuman(text: string | null | undefined): boolean {
  if (!text) return false;
  const value = text.toLowerCase();
  if (/\bescalat/.test(value)) return true;
  if (/\b(human|real person|a person|someone else|on[- ]call lead)\b/.test(value)) return true;
  if (/\b(talk|speak|transfer|hand)\b.{0,40}\b(person|human|engineer|commander)\b/.test(value)) {
    return true;
  }
  if (/\bhand (this|it|them) (off|over)\b/.test(value)) return true;
  return false;
}
