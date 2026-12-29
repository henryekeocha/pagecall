import type { ClusterClient } from "../k8s/types";
import { redactInternalConfig } from "../llm/prompt";
import { callerAskedForHuman } from "../twilio/ack";
import type { EscalationRecord, GuardrailEvent } from "../types";
import { isMutatingTool, isPostmortemTool } from "./definitions";
import { redactPin, verifyPin } from "./pin";

export interface ToolRuntime {
  pin: string;
  cluster: ClusterClient;
  defaultDeployment: string;
  callerPhone: string | null;
  lastCallerText?: string | null;
  previousAgentText?: string | null;
  sendPostmortem: (summary: string) => Promise<{ summary: string; skipped?: boolean }>;
  onGuardrail: (event: Omit<GuardrailEvent, "id" | "ts">) => Promise<void> | void;
  onEscalate: (record: EscalationRecord) => Promise<void> | void;
}

export interface ToolResult {
  ok: boolean;
  summary: string;
  data?: unknown;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const deployment = asString(args.deployment, runtime.defaultDeployment);

  if (isMutatingTool(name)) {
    const check = verifyPin(asString(args.pin), runtime.pin);
    await runtime.onGuardrail({
      action: name,
      allowed: check.ok,
      detail: check.ok
        ? `${name} authorized with matching PIN`
        : `${name} rejected: ${check.reason}`,
    });
    if (!check.ok) {
      return { ok: false, summary: check.message };
    }
  }

  try {
    switch (name) {
      case "get_cluster_health": {
        const health = await runtime.cluster.getHealth(deployment);
        return { ok: true, summary: health.summary, data: health };
      }
      case "inspect_recent_deploys": {
        const history = await runtime.cluster.inspectDeploys(deployment);
        return { ok: true, summary: history.summary, data: history };
      }
      case "read_error_logs": {
        const logs = await runtime.cluster.readErrorLogs(deployment);
        return { ok: true, summary: logs.summary, data: { lines: logs.lines } };
      }
      case "rollback_deployment": {
        const result = await runtime.cluster.rollback(deployment);
        return { ok: true, summary: result.summary, data: result };
      }
      case "scale_deployment": {
        const replicas = asInt(args.replicas);
        if (replicas === null) {
          return { ok: false, summary: "Scale requires an integer replica count." };
        }
        const result = await runtime.cluster.scale(deployment, replicas);
        return { ok: true, summary: result.summary, data: result };
      }
      case "escalate_to_human": {
        const reason = redactInternalConfig(
          asString(args.reason, "Caller requested a human follow-up."),
        );
        if (!callerAskedForHuman(runtime.lastCallerText, runtime.previousAgentText)) {
          return {
            ok: false,
            summary:
              "Handoff was not recorded. Ask the caller to confirm they want a person to follow up. No human has been notified.",
          };
        }
        const record: EscalationRecord = {
          ts: Date.now(),
          reason,
          handoff: {
            deployment,
            caller: runtime.callerPhone,
            reason,
            notified: false,
            channel: "war-room",
            label: "War Room handoff recorded. No human was paged or called.",
          },
        };
        await runtime.onEscalate(record);
        return {
          ok: true,
          summary: `Handoff notes saved on the incident page for the on-call engineer. PageCall cannot page a person directly yet. Reason: ${reason}`,
          data: record,
        };
      }
      case "send_postmortem_sms":
      case "log_postmortem": {
        const summary = redactInternalConfig(
          asString(args.summary, "Incident update: checkout-api investigation is complete."),
        );
        const result = await runtime.sendPostmortem(summary);
        return { ok: true, summary: result.summary, data: result };
      }
      default:
        if (isPostmortemTool(name)) {
          return { ok: false, summary: "Postmortem logging failed." };
        }
        return { ok: false, summary: `Unknown tool ${name}.` };
    }
  } catch (error) {
    return {
      ok: false,
      summary: error instanceof Error ? error.message : "Tool execution failed.",
    };
  }
}

export function auditArgs(args: Record<string, unknown>): Record<string, unknown> {
  return redactPin(args);
}
