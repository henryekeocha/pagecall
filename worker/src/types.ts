export type IncidentStatus =
  | "idle"
  | "investigating"
  | "mitigating"
  | "recovered"
  | "escalated";

export type Severity = "SEV1" | "SEV2" | "SEV3";

export type K8sMode = "live" | "sandbox";

export type TranscriptRole = "caller" | "agent" | "system";

export interface TranscriptTurn {
  id: string;
  ts: number;
  role: TranscriptRole;
  text: string;
  interrupted?: boolean;
  partial?: boolean;
  clearPartial?: boolean;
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

export interface EscalationRecord {
  ts: number;
  reason: string;
  handoff: Record<string, unknown>;
}

export interface PostmortemRecord {
  ts: number;
  summary: string;
  channel: "sms" | "war-room";
  smsSid?: string;
}

export interface IncidentSnapshot {
  incidentId: string;
  status: IncidentStatus;
  severity: Severity;
  service: string;
  title: string;
  pin: string;
  startedAt: number | null;
  recoveredAt: number | null;
  mttrMs: number | null;
  k8sMode: K8sMode;
  callActive: boolean;
  callSid: string | null;
  callerPhone: string | null;
  transcripts: TranscriptTurn[];
  tools: ToolAuditEvent[];
  guardrails: GuardrailEvent[];
  cluster: ClusterHealth;
  deploys: DeployHistory;
  escalation: EscalationRecord | null;
  postmortem: PostmortemRecord | null;
  spokenPreview: string;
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
  mode: K8sMode;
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

export interface DeployHistory {
  deployment: string;
  revisions: DeployRevision[];
  summary: string;
}

export interface UiEvent {
  type:
    | "snapshot"
    | "transcript"
    | "barge_in"
    | "tool"
    | "cluster"
    | "status"
    | "guardrail"
    | "escalation"
    | "mttr"
    | "error";
  payload: unknown;
}

export interface CallerProfile {
  phone: string;
  lastIncidentId: string | null;
  lastService: string | null;
  lastSummary: string | null;
  history: CallerHistoryItem[];
}

export interface CallerHistoryItem {
  incidentId: string;
  startedAt: number;
  endedAt: number | null;
  service: string;
  summary: string;
  outcome: string;
}

export interface ConversationRelayInbound {
  type: string;
  [key: string]: unknown;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  name?: string;
  toolCalls?: LlmToolCall[];
}
