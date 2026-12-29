export type IncidentStatus =
  | "idle"
  | "investigating"
  | "mitigating"
  | "recovered"
  | "escalated";

export interface TranscriptTurn {
  id: string;
  ts: number;
  role: "caller" | "agent" | "system";
  text: string;
  interrupted?: boolean;
  partial?: boolean;
  clearPartial?: boolean;
}

export interface PostmortemRecord {
  ts: number;
  summary: string;
  channel: "sms" | "war-room";
  smsSid?: string;
}

export interface ToolAuditEvent {
  id: string;
  ts: number;
  name: string;
  args: Record<string, unknown>;
  latencyMs: number;
  ok: boolean;
  summary: string;
}

export interface GuardrailEvent {
  id: string;
  ts: number;
  action: string;
  allowed: boolean;
  detail: string;
}

export interface PodView {
  name: string;
  phase: string;
  ready: boolean;
  restarts: number;
  reason?: string;
  terminating?: boolean;
}

export interface ClusterHealth {
  mode: "live" | "sandbox";
  namespace: string;
  deployment: string;
  desiredReplicas: number;
  readyReplicas: number;
  availableReplicas: number;
  revision: string;
  image: string;
  healthy: boolean;
  pods: PodView[];
  warningEvents: string[];
  summary: string;
  terminatingPods?: number;
  servingReplicas?: number;
}

export interface DeployRevision {
  revision: string;
  replicaSet: string;
  image: string;
  replicas: number;
  createdAt: string;
  changeCause: string;
  current: boolean;
}

export interface IncidentSnapshot {
  incidentId: string;
  status: IncidentStatus;
  severity: "SEV1" | "SEV2" | "SEV3";
  service: string;
  title: string;
  pin: string;
  startedAt: number | null;
  recoveredAt: number | null;
  mttrMs: number | null;
  k8sMode: "live" | "sandbox";
  callActive: boolean;
  callSid: string | null;
  callerPhone: string | null;
  transcripts: TranscriptTurn[];
  tools: ToolAuditEvent[];
  guardrails: GuardrailEvent[];
  cluster: ClusterHealth;
  deploys: { deployment: string; revisions: DeployRevision[]; summary: string };
  escalation: { ts: number; reason: string; handoff?: Record<string, unknown> } | null;
  postmortem: PostmortemRecord | null;
  spokenPreview: string;
}

export interface UiEvent {
  type: string;
  payload: unknown;
}
