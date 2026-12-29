import type { IncidentSnapshot } from "../types";

const revisions = Array.from({ length: 10 }, (_, index) => {
  const revision = String(18 - index);
  const broken = Number(revision) % 2 === 1;
  return {
    revision,
    replicaSet: `checkout-api-${revision}abc`,
    image: broken
      ? "public.ecr.aws/docker/library/busybox:1.36"
      : "public.ecr.aws/nginx/nginx:1.27-alpine",
    replicas: revision === "18" ? 3 : 0,
    createdAt: "2026-12-28T04:41:04Z",
    changeCause: broken
      ? "fault inject checkout-api v2.0.0-rc1 missing CHECKOUT_DB_DSN"
      : "rollback to earlier nginx template",
    current: revision === "18",
  };
});

export const LAYOUT_FIXTURE: IncidentSnapshot = {
  incidentId: "INC-LAYOUT-FIXTURE",
  status: "escalated",
  severity: "SEV1",
  service: "checkout-api",
  title: "checkout-api SEV1",
  pin: "2028",
  startedAt: Date.now() - 86_000,
  recoveredAt: Date.now() - 20_000,
  mttrMs: 66_000,
  k8sMode: "live",
  callActive: false,
  callSid: "CA-FIXTURE",
  callerPhone: "+15555550100",
  transcripts: Array.from({ length: 16 }, (_, index) => ({
    id: `turn-${index}`,
    ts: Date.now() - (8 - index) * 4000,
    role: index % 2 === 0 ? "caller" : "agent",
    text:
      index % 2 === 0
        ? "Please check the latest rollout and tell me whether checkout-api is serving traffic."
        : "Checkout API is healthy on the restored nginx revision. Older pods have finished shutting down.",
  })),
  tools: Array.from({ length: 12 }, (_, index) => ({
    id: `tool-${index}`,
    ts: Date.now() - (12 - index) * 2000,
    name: ["get_cluster_health", "inspect_recent_deploys", "read_error_logs", "rollback_deployment"][index % 4]!,
    args: { deployment: "checkout-api" },
    latencyMs: 20 + index,
    ok: index !== 3,
    summary:
      "checkout-api is healthy in incident-demo. 3 of 3 replicas are ready on revision 18. public.ecr.aws/nginx/nginx:1.27-alpine",
  })),
  guardrails: [
    {
      id: "g1",
      ts: Date.now() - 10_000,
      action: "rollback_deployment",
      allowed: false,
      detail: "rollback_deployment rejected: mismatch",
    },
    {
      id: "g2",
      ts: Date.now() - 8_000,
      action: "rollback_deployment",
      allowed: true,
      detail: "rollback_deployment authorized with matching PIN",
    },
  ],
  cluster: {
    mode: "live",
    namespace: "incident-demo",
    deployment: "checkout-api",
    desiredReplicas: 3,
    readyReplicas: 3,
    availableReplicas: 3,
    revision: "18",
    image: "public.ecr.aws/nginx/nginx:1.27-alpine",
    healthy: true,
    servingReplicas: 3,
    terminatingPods: 1,
    pods: [
      { name: "checkout-api-75dd5dd7f8-j9zgj", phase: "Running", ready: true, restarts: 0 },
      { name: "checkout-api-75dd5dd7f8-mj8t5", phase: "Running", ready: true, restarts: 0 },
      { name: "checkout-api-75dd5dd7f8-xsvxj", phase: "Running", ready: true, restarts: 0 },
      {
        name: "checkout-api-7747b58c68-lfjvw",
        phase: "Running",
        ready: false,
        restarts: 1,
        reason: "Terminating",
        terminating: true,
      },
    ],
    warningEvents: [],
    summary: "checkout-api is healthy in incident-demo. 3 of 3 replicas are ready on revision 18.",
  },
  deploys: {
    deployment: "checkout-api",
    revisions,
    summary: "Current revision 18 uses the restored nginx image.",
  },
  escalation: {
    ts: Date.now() - 5000,
    reason:
      "Caller asked for a human to take over. Rollback succeeded and 3 of 3 replicas are ready. Open item: the rc1 build must include CHECKOUT_DB_DSN before re-release.",
  },
  postmortem: {
    ts: Date.now() - 7000,
    channel: "war-room",
    summary:
      "INC-LAYOUT-FIXTURE, checkout-api SEV1. Revision 17 was missing CHECKOUT_DB_DSN and the new pod failed to start while older nginx pods kept serving. Rolled back with PIN confirmation. Kubernetes assigned revision 18 for the restored nginx template. Open item: add CHECKOUT_DB_DSN before releasing the rc1 build again.",
  },
  spokenPreview: "",
};
