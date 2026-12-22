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

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "get_cluster_health",
    description:
      "Read-only. Return deployment readiness, replica counts, pod phases, restart counts, and recent warning events.",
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
      "Read-only. Return a speech-safe summary of recent error lines from unhealthy pods.",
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
      "MUTATING. Roll the deployment back to the previous ReplicaSet revision. Requires the 4-digit verbal confirmation PIN.",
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
      "MUTATING. Scale a deployment to the requested replica count. Requires the 4-digit verbal confirmation PIN.",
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
      "Log an escalation, emit a War Room alert, and return handoff metadata for a human incident commander.",
    mutating: false,
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Why a human should take over.",
        },
      },
      required: ["reason"],
    },
  },
  {
    name: "send_postmortem_sms",
    description:
      "Send a concise incident summary by SMS when enabled. No-ops with an audit log when disabled.",
    mutating: false,
    parameters: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "Short postmortem text suitable for SMS.",
        },
      },
    },
  },
];

export function openaiTools() {
  return TOOL_DEFINITIONS.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

export function anthropicTools() {
  return TOOL_DEFINITIONS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
}

export function isMutatingTool(name: string): boolean {
  return TOOL_DEFINITIONS.some((tool) => tool.name === name && tool.mutating);
}
