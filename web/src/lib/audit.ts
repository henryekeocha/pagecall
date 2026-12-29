export const TOOL_LABELS: Record<string, string> = {
  get_cluster_health: "Checked cluster health",
  inspect_recent_deploys: "Checked recent deploys",
  read_error_logs: "Read error logs",
  rollback_deployment: "Rolled back the deployment",
  scale_deployment: "Scaled the deployment",
  escalate_to_human: "Recorded a War Room handoff",
  send_postmortem_sms: "Logged the postmortem",
  log_postmortem: "Logged the postmortem",
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name.replaceAll("_", " ");
}

export function toolOutcome(ok: boolean, name: string): string {
  if (ok) return "Succeeded";
  if (name === "rollback_deployment" || name === "scale_deployment") return "Blocked";
  return "Did not run";
}

export function formatArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args).filter(([, value]) => value !== undefined && value !== "");
  if (entries.length === 0) return "";
  return entries
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(" · ");
}

export function compactSummary(summary: string): string {
  const clipped = summary.replace(/\s+/g, " ").trim();
  return clipped.length > 110 ? `${clipped.slice(0, 107)}...` : clipped;
}
