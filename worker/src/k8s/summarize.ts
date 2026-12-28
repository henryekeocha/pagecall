import type { ClusterHealth, DeployHistory, K8sMode, PodView } from "../types";
import type { K8sDeployment, K8sEvent, K8sPod, K8sReplicaSet } from "./types";

export function replicaRevision(meta?: { annotations?: Record<string, string> }): string {
  return meta?.annotations?.["deployment.kubernetes.io/revision"] ?? "0";
}

export function containerImage(template?: {
  spec?: { containers?: Array<{ image?: string }> };
}): string {
  return template?.spec?.containers?.[0]?.image ?? "unknown";
}

export function podView(pod: K8sPod): PodView {
  const status = pod.status?.containerStatuses?.[0];
  const waiting = status?.state?.waiting?.reason;
  const terminated = status?.state?.terminated?.reason;
  return {
    name: pod.metadata?.name ?? "unknown",
    phase: pod.status?.phase ?? "Unknown",
    ready: Boolean(status?.ready),
    restarts: status?.restartCount ?? 0,
    reason: waiting || terminated,
  };
}

export function summarizeHealth(health: Omit<ClusterHealth, "summary">): string {
  if (health.healthy) {
    return `${health.deployment} is healthy in ${health.namespace}. ${health.readyReplicas} of ${health.desiredReplicas} replicas are ready on revision ${health.revision}.`;
  }
  const crashing = health.pods.filter(
    (pod) => pod.reason === "CrashLoopBackOff" || pod.restarts > 0 || !pod.ready,
  );
  const restartTotal = health.pods.reduce((sum, pod) => sum + pod.restarts, 0);
  const failing =
    crashing.length === 1 ? "1 pod is failing" : `${crashing.length} pods are failing`;
  return `${health.deployment} is unhealthy. ${health.readyReplicas} of ${health.desiredReplicas} replicas are ready. ${failing}, with ${restartTotal} restarts total. Active revision ${health.revision} is running image ${health.image}.`;
}

export function summarizeDeploys(history: Omit<DeployHistory, "summary">): string {
  if (history.revisions.length === 0) {
    return `No rollout history found for ${history.deployment}.`;
  }
  const current = history.revisions.find((rev) => rev.current) ?? history.revisions[0];
  const previous = history.revisions.find((rev) => !rev.current);
  const currentText = `Current revision ${current.revision} uses image ${current.image}, cause: ${current.changeCause || "not recorded"}.`;
  if (!previous) return currentText;
  return `${currentText} Previous revision ${previous.revision} used image ${previous.image}.`;
}

export function summarizeLogs(lines: string[]): string {
  if (lines.length === 0) return "No recent error logs were found on the failing pods.";
  const clipped = lines.slice(0, 4).map((line) => line.replace(/\s+/g, " ").trim());
  return `Recent errors: ${clipped.join(" ")}`;
}

export function warningEventLines(events: K8sEvent[], deployment: string): string[] {
  return events
    .filter((event) => (event.type ?? "").toLowerCase() === "warning")
    .filter((event) => {
      const name = event.involvedObject?.name ?? "";
      return name.includes(deployment) || name.startsWith(deployment);
    })
    .slice(0, 8)
    .map((event) => `${event.reason ?? "Warning"}: ${event.message ?? "no message"}`);
}

export function ownedByDeployment(rs: K8sReplicaSet, deployment: K8sDeployment): boolean {
  const uid = deployment.metadata?.uid;
  const name = deployment.metadata?.name;
  return Boolean(
    rs.metadata?.ownerReferences?.some(
      (owner) => owner.uid === uid || (owner.kind === "Deployment" && owner.name === name),
    ),
  );
}

export function emptyHealth(mode: K8sMode, namespace: string, deployment: string): ClusterHealth {
  const health: Omit<ClusterHealth, "summary"> = {
    mode,
    namespace,
    deployment,
    desiredReplicas: 0,
    readyReplicas: 0,
    availableReplicas: 0,
    revision: "0",
    image: "unknown",
    healthy: false,
    pods: [],
    warningEvents: [],
  };
  return { ...health, summary: summarizeHealth(health) };
}
