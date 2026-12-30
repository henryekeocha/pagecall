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

export function isTerminatingPod(pod: K8sPod): boolean {
  return Boolean(pod.metadata?.deletionTimestamp);
}

export function isFinishedPod(pod: K8sPod): boolean {
  const phase = pod.status?.phase;
  return phase === "Succeeded" || phase === "Failed";
}

export function podView(pod: K8sPod): PodView {
  const status = pod.status?.containerStatuses?.[0];
  const waiting = status?.state?.waiting?.reason;
  const terminated = status?.state?.terminated?.reason;
  const terminating = isTerminatingPod(pod);
  return {
    name: pod.metadata?.name ?? "unknown",
    phase: pod.status?.phase ?? "Unknown",
    ready: Boolean(status?.ready) && !terminating,
    restarts: status?.restartCount ?? 0,
    reason: terminating ? "Terminating" : waiting || terminated,
    terminating,
  };
}

export function currentReplicaSet(
  deployment: K8sDeployment,
  replicaSets: K8sReplicaSet[],
): K8sReplicaSet | null {
  const revision = replicaRevision(deployment.metadata);
  const owned = replicaSets.filter((rs) => ownedByDeployment(rs, deployment));
  return (
    owned.find((rs) => replicaRevision(rs.metadata) === revision) ??
    owned.sort((a, b) => Number(replicaRevision(b.metadata)) - Number(replicaRevision(a.metadata)))[0] ??
    null
  );
}

export function podBelongsToReplicaSet(pod: K8sPod, replicaSet: K8sReplicaSet | null): boolean {
  if (!replicaSet) return true;
  const rsName = replicaSet.metadata?.name;
  const rsUid = replicaSet.metadata?.uid;
  const hash = replicaSet.metadata?.labels?.["pod-template-hash"];
  if (
    pod.metadata?.ownerReferences?.some(
      (owner) => owner.uid === rsUid || (owner.kind === "ReplicaSet" && owner.name === rsName),
    )
  ) {
    return true;
  }
  return Boolean(hash && pod.metadata?.labels?.["pod-template-hash"] === hash);
}

export function selectCurrentPods(
  pods: K8sPod[],
  replicaSet: K8sReplicaSet | null,
): { current: K8sPod[]; terminating: K8sPod[] } {
  const terminating = pods.filter((pod) => isTerminatingPod(pod) || isFinishedPod(pod));
  const live = pods.filter((pod) => !isTerminatingPod(pod) && !isFinishedPod(pod));
  const current = replicaSet ? live.filter((pod) => podBelongsToReplicaSet(pod, replicaSet)) : live;
  return {
    current: current.length > 0 ? current : live,
    terminating,
  };
}

export function summarizeHealth(health: Omit<ClusterHealth, "summary">): string {
  if (health.healthy) {
    const leftover =
      (health.terminatingPods ?? 0) > 0
        ? ` ${health.terminatingPods} older pod${health.terminatingPods === 1 ? " is" : "s are"} still shutting down.`
        : "";
    const replicaWord = health.readyReplicas === 1 ? "replica is" : "replicas are";
    return `${health.deployment} is healthy in ${health.namespace}. All ${health.readyReplicas} ${replicaWord} ready on revision ${health.revision}.${leftover}`;
  }
  const currentPods = health.pods.filter((pod) => !pod.terminating);
  const crashing = currentPods.filter(
    (pod) => pod.reason === "CrashLoopBackOff" || pod.restarts > 0 || !pod.ready,
  );
  const restartTotal = currentPods.reduce((sum, pod) => sum + pod.restarts, 0);
  const restartWord = restartTotal === 1 ? "restart" : "restarts";
  const failing =
    crashing.length === 1 ? "1 pod is failing" : `${crashing.length} pods are failing`;
  const serving = health.servingReplicas ?? health.readyReplicas;
  if (serving > health.readyReplicas) {
    const failingStart =
      crashing.length === 1
        ? "1 pod is failing to start"
        : `${crashing.length} pods are failing to start`;
    return `${health.deployment} is rolling out revision ${health.revision}. ${serving} older pod${serving === 1 ? " is" : "s are"} still serving. On the new revision, ${failingStart}, with ${restartTotal} ${restartWord}. Active image ${health.image}.`;
  }
  return `${health.deployment} is unhealthy. ${health.readyReplicas} of ${health.desiredReplicas} current replicas are ready. ${failing}, with ${restartTotal} ${restartWord} total. Active revision ${health.revision} is running image ${health.image}.`;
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

function eventTime(event: K8sEvent): number {
  const raw = event.lastTimestamp || event.eventTime || event.metadata?.creationTimestamp || "";
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function warningEventLines(
  events: K8sEvent[],
  deployment: string,
  currentPodNames: string[] = [],
): string[] {
  const names = new Set(currentPodNames);
  const seen = new Set<string>();
  return events
    .filter((event) => (event.type ?? "").toLowerCase() === "warning")
    .filter((event) => {
      const name = event.involvedObject?.name ?? "";
      if (names.size > 0) return names.has(name) || name === deployment;
      return name.includes(deployment) || name.startsWith(deployment);
    })
    .sort((a, b) => eventTime(b) - eventTime(a))
    .map((event) => `${event.reason ?? "Warning"}: ${event.message ?? "no message"}`)
    .filter((line) => {
      if (seen.has(line)) return false;
      seen.add(line);
      return true;
    })
    .slice(0, 6);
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
    terminatingPods: 0,
  };
  return { ...health, summary: "Cluster status is refreshing." };
}
