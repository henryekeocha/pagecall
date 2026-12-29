import type { CallerProfile } from "../types";

export function formatCallerContext(profile: CallerProfile | null): string {
  if (!profile || profile.history.length === 0) {
    return "";
  }
  const last = profile.history[0];
  const lines = [
    `Caller last contacted us about incident ${last.incidentId} on service ${last.service}.`,
    `Previous outcome: ${humanOutcome(last.outcome)}. Summary: ${last.summary.replace(/[.]+$/, "")}.`,
  ];
  if (profile.history.length > 1) {
    lines.push(`This number has ${profile.history.length} recorded incidents.`);
  }
  return lines.join(" ");
}

function humanOutcome(outcome: string): string {
  const value = outcome.replace(/[.]+$/, "").trim();
  if (!value) return "call ended";
  if (/websocket|socket closed|twilio status/i.test(value)) return "call ended";
  return value;
}
