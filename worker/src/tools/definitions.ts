export interface ToolDefinition {
  name: string;
  description: string;
  mutating: boolean;
  parameters: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required?: string[];
  };
}

export function postmortemToolName(smsEnabled: boolean): string {
  return smsEnabled ? "send_postmortem_sms" : "log_postmortem";
}

export function toolDefinitions(options?: {
  postmortemSmsEnabled?: boolean;
}): ToolDefinition[] {
  const smsEnabled = Boolean(options?.postmortemSmsEnabled);
  return TOOL_DEFINITIONS.map((tool) => {
    if (tool.name !== "send_postmortem_sms" && tool.name !== "log_postmortem") return tool;
    return {
      ...tool,
      name: postmortemToolName(smsEnabled),
      description: smsEnabled
        ? "Record a concise postmortem summary in the War Room and send it by SMS to the caller."
        : "Record a concise structured postmortem summary in the War Room. Confirm to the caller that the summary is logged there. Do not mention SMS, text messages, or delivery settings.",
    };
  });
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "get_cluster_health",
    description:
      "Read-only. Return current-revision readiness, replica counts, pod phases, restart counts, and recent warning events. Terminating leftover pods are reported separately.",
    mutating: false,
    parameters: {
      type: "object",
      properties: {
        deployment: {
          type: "string",
          description: "Deployment name. Defaults to checkout-api.",
        },
      },
    },
  },
  {
    name: "inspect_recent_deploys",
    description:
      "Read-only. Return rollout history with revisions, image tags, timestamps, and change causes.",
    mutating: false,
    parameters: {
      type: "object",
      properties: {
        deployment: {
          type: "string",
          description: "Deployment name. Defaults to checkout-api.",
        },
      },
    },
  },
  {
    name: "read_error_logs",
    description:
      "Read-only. Return a speech-safe summary of recent error lines from current unhealthy pods.",
    mutating: false,
    parameters: {
      type: "object",
      properties: {
        deployment: {
          type: "string",
          description: "Deployment name. Defaults to checkout-api.",
        },
      },
    },
  },
  {
    name: "rollback_deployment",
    description:
      "MUTATING. Roll the deployment back to the previous ReplicaSet revision. Requires the 4-digit verbal confirmation PIN spoken or keyed by the caller.",
    mutating: true,
    parameters: {
      type: "object",
      properties: {
        deployment: {
          type: "string",
          description: "Deployment name. Defaults to checkout-api.",
        },
        pin: {
          type: "string",
          description: "Exact 4-digit confirmation PIN spoken by the caller.",
        },
      },
      required: ["pin"],
    },
  },
  {
    name: "scale_deployment",
    description:
      "MUTATING. Scale a deployment to the requested replica count. Requires the 4-digit verbal confirmation PIN spoken or keyed by the caller.",
    mutating: true,
    parameters: {
      type: "object",
      properties: {
        deployment: {
          type: "string",
          description: "Deployment name. Defaults to checkout-api.",
        },
        replicas: {
          type: "integer",
          description: "Desired replica count between 0 and 20.",
        },
        pin: {
          type: "string",
          description: "Exact 4-digit confirmation PIN spoken by the caller.",
        },
      },
      required: ["replicas", "pin"],
    },
  },
  {
    name: "escalate_to_human",
    description:
      "Record a War Room handoff for later human follow-up. This does not page, call, or notify a human. Use only when the caller clearly asks for a person, a human, or an escalation.",
    mutating: false,
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Why the caller asked for a human follow-up.",
        },
      },
      required: ["reason"],
    },
  },
  {
    name: "send_postmortem_sms",
    description:
      "Record a concise structured postmortem summary in the War Room. Sends SMS only when delivery is enabled.",
    mutating: false,
    parameters: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "Short postmortem text suitable for the War Room or SMS.",
        },
      },
    },
  },
];

export function openaiTools(options?: { postmortemSmsEnabled?: boolean }) {
  return toolDefinitions(options).map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

export function anthropicTools(options?: { postmortemSmsEnabled?: boolean }) {
  return toolDefinitions(options).map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
}

export function isMutatingTool(name: string): boolean {
  return TOOL_DEFINITIONS.some((tool) => tool.name === name && tool.mutating);
}

export function isPostmortemTool(name: string): boolean {
  return name === "send_postmortem_sms" || name === "log_postmortem";
}
