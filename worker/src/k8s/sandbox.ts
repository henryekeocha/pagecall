import type { ClusterHealth, DeployHistory, DeployRevision, PodView } from "../types";
import type { ClusterClient } from "./types";
import { summarizeDeploys, summarizeHealth, summarizeLogs } from "./summarize";

export interface SandboxRevision {
  revision: string;
  replicaSet: string;
  image: string;
  changeCause: string;
  createdAt: string;
  healthy: boolean;
}

export interface SandboxCluster {
  namespace: string;
  deployment: string;
  replicas: number;
  currentRevision: string;
  revisions: SandboxRevision[];
  pods: PodView[];
  warningEvents: string[];
  logs: string[];
}

const HEALTHY_IMAGE = "checkout-api:v1.4.2";
const BROKEN_IMAGE = "checkout-api:v2.0.0-rc1";

function healthyPods(deployment: string, replicas: number): PodView[] {
  return Array.from({ length: replicas }, (_, index) => ({
    name: `${deployment}-6d4f9c7b8-${["h2k9p", "m4q1w", "t8n3c", "p1v7a", "r6s2d"][index] ?? `n${index}`}`,
    phase: "Running",
    ready: true,
    restarts: 0,
  }));
}

function brokenPods(deployment: string, replicas: number): PodView[] {
  return Array.from({ length: replicas }, (_, index) => ({
    name: `${deployment}-7c9b4d2f1-${["x9k2a", "q3m8p", "w1t6c", "z4n7b", "v2h5d"][index] ?? `b${index}`}`,
    phase: "Running",
    ready: false,
    restarts: 6 + index,
    reason: "CrashLoopBackOff",
  }));
}

export function createHealthySandbox(
  namespace = "incident-demo",
  deployment = "checkout-api",
): SandboxCluster {
  const createdAt = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
  return {
    namespace,
    deployment,
    replicas: 3,
    currentRevision: "1",
    revisions: [
      {
        revision: "1",
        replicaSet: `${deployment}-6d4f9c7b8`,
        image: HEALTHY_IMAGE,
        changeCause: "release checkout-api v1.4.2",
        createdAt,
        healthy: true,
      },
    ],
    pods: healthyPods(deployment, 3),
    warningEvents: [],
    logs: [
      "INFO checkout-api listening on :8080",
      "INFO ready to accept checkout traffic",
    ],
  };
}

export function injectSandboxFault(cluster: SandboxCluster): SandboxCluster {
  const nextRevision = String(
    Math.max(...cluster.revisions.map((rev) => Number(rev.revision) || 0), 0) + 1,
  );
  const createdAt = new Date().toISOString();
  const replicaSet = `${cluster.deployment}-7c9b4d2f1`;
  return {
    ...cluster,
    currentRevision: nextRevision,
    revisions: [
      {
        revision: nextRevision,
        replicaSet,
        image: BROKEN_IMAGE,
        changeCause: "rollout checkout-api v2.0.0-rc1 with missing CHECKOUT_DB_DSN",
        createdAt,
        healthy: false,
      },
      ...cluster.revisions.filter((rev) => rev.revision !== nextRevision),
    ],
    pods: brokenPods(cluster.deployment, cluster.replicas),
    warningEvents: [
      "BackOff: Back-off restarting failed container checkout-api",
      "Unhealthy: Readiness probe failed: HTTP probe failed with statuscode: 500",
      "Failed: Error: failed to start container: missing CHECKOUT_DB_DSN",
    ],
    logs: [
      "FATAL: missing required environment variable CHECKOUT_DB_DSN",
      "panic: checkout-api cannot open database connection pool",
      "Error: CrashLoopBackOff: container exited with code 1",
    ],
  };
}

export function rollbackSandbox(cluster: SandboxCluster): SandboxCluster {
  const current = cluster.revisions.find((rev) => rev.revision === cluster.currentRevision);
  const previous = cluster.revisions
    .filter((rev) => Number(rev.revision) < Number(cluster.currentRevision))
    .sort((a, b) => Number(b.revision) - Number(a.revision))[0];
  if (!previous) {
    throw new Error("No previous revision is available to roll back to.");
  }
  const restoredHealthy = previous.healthy;
  return {
    ...cluster,
    currentRevision: previous.revision,
    revisions: cluster.revisions.map((rev) =>
      rev.revision === previous.revision
        ? { ...rev, changeCause: `rollback from revision ${current?.revision ?? "unknown"}` }
        : rev,
    ),
    pods: restoredHealthy
      ? healthyPods(cluster.deployment, cluster.replicas)
      : brokenPods(cluster.deployment, cluster.replicas),
    warningEvents: restoredHealthy ? [] : cluster.warningEvents,
    logs: restoredHealthy
      ? [
          "INFO checkout-api listening on :8080",
          "INFO recovered after rollback to previous revision",
        ]
      : cluster.logs,
  };
}

export function scaleSandbox(cluster: SandboxCluster, replicas: number): SandboxCluster {
  const healthy = cluster.revisions.find((rev) => rev.revision === cluster.currentRevision)?.healthy ?? false;
  return {
    ...cluster,
    replicas,
    pods: healthy
      ? healthyPods(cluster.deployment, replicas)
      : brokenPods(cluster.deployment, replicas),
  };
}

export function sandboxHealth(cluster: SandboxCluster): ClusterHealth {
  const current = cluster.revisions.find((rev) => rev.revision === cluster.currentRevision);
  const ready = cluster.pods.filter((pod) => pod.ready).length;
  const health: Omit<ClusterHealth, "summary"> = {
    mode: "sandbox",
    namespace: cluster.namespace,
    deployment: cluster.deployment,
    desiredReplicas: cluster.replicas,
    readyReplicas: ready,
    availableReplicas: ready,
    revision: cluster.currentRevision,
    image: current?.image ?? "unknown",
    healthy: Boolean(current?.healthy) && ready === cluster.replicas,
    pods: cluster.pods,
    warningEvents: cluster.warningEvents,
    terminatingPods: 0,
    servingReplicas: ready,
  };
  return { ...health, summary: summarizeHealth(health) };
}

export function sandboxDeploys(cluster: SandboxCluster): DeployHistory {
  const revisions: DeployRevision[] = [...cluster.revisions]
    .sort((a, b) => Number(b.revision) - Number(a.revision))
    .map((rev) => ({
      revision: rev.revision,
      replicaSet: rev.replicaSet,
      image: rev.image,
      replicas: rev.revision === cluster.currentRevision ? cluster.replicas : 0,
      createdAt: rev.createdAt,
      changeCause: rev.changeCause,
      current: rev.revision === cluster.currentRevision,
    }));
  const history = { deployment: cluster.deployment, revisions };
  return { ...history, summary: summarizeDeploys(history) };
}

export class MemorySandboxStore {
  constructor(private cluster: SandboxCluster) {}

  get(): SandboxCluster {
    return this.cluster;
  }

  set(cluster: SandboxCluster): void {
    this.cluster = cluster;
  }
}

export class SandboxK8sClient implements ClusterClient {
  constructor(
    private readonly store: {
      get(): Promise<SandboxCluster> | SandboxCluster;
      set(cluster: SandboxCluster): Promise<void> | void;
    },
  ) {}

  private async read(): Promise<SandboxCluster> {
    return this.store.get();
  }

  async getHealth(): Promise<ClusterHealth> {
    return sandboxHealth(await this.read());
  }

  async inspectDeploys(): Promise<DeployHistory> {
    return sandboxDeploys(await this.read());
  }

  async readErrorLogs(): Promise<{ summary: string; lines: string[] }> {
    const cluster = await this.read();
    const lines = cluster.logs.filter((line) => /error|fatal|panic|crash|fail/i.test(line));
    return { summary: summarizeLogs(lines.length ? lines : cluster.logs.slice(-3)), lines };
  }

  async rollback(): Promise<{ summary: string; revision: string }> {
    const next = rollbackSandbox(await this.read());
    await this.store.set(next);
    return {
      revision: next.currentRevision,
      summary: `Restored the previous healthy template. Sandbox recorded that rollback as revision ${next.currentRevision}. Ready replicas are recovering.`,
    };
  }

  async scale(_deployment: string, replicas: number): Promise<{ summary: string; replicas: number }> {
    if (!Number.isInteger(replicas) || replicas < 0 || replicas > 20) {
      throw new Error("Replica count must be an integer between 0 and 20.");
    }
    const next = scaleSandbox(await this.read(), replicas);
    await this.store.set(next);
    return {
      replicas,
      summary: `Scaled ${next.deployment} to ${replicas} replicas.`,
    };
  }

  async injectFault(): Promise<void> {
    const current = await this.read();
    const healthy = current.revisions.find((rev) => rev.revision === current.currentRevision)?.healthy;
    const baseline = healthy
      ? current
      : createHealthySandbox(current.namespace, current.deployment);
    await this.store.set(injectSandboxFault(baseline));
  }

  async resetHealthy(): Promise<void> {
    const current = await this.read();
    await this.store.set(createHealthySandbox(current.namespace, current.deployment));
  }
}
