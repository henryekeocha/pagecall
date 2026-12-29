import type { AppConfig } from "../config";
import { resolveFetch, type FetchImpl } from "../fetch";
import {
  friendlyK8sError,
  isRetryableK8sError,
  K8S_RETRY_LIMIT,
  withTimeout,
} from "./timeout";
import type { ClusterHealth, DeployHistory, DeployRevision } from "../types";
import {
  containerImage,
  currentReplicaSet,
  ownedByDeployment,
  podView,
  replicaRevision,
  selectCurrentPods,
  summarizeDeploys,
  summarizeHealth,
  summarizeLogs,
  warningEventLines,
} from "./summarize";
import type {
  ClusterClient,
  K8sDeployment,
  K8sEvent,
  K8sList,
  K8sPod,
  K8sReplicaSet,
} from "./types";

export class K8sApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class K8sClient implements ClusterClient {
  constructor(
    private readonly options: {
      apiUrl: string;
      token: string;
      namespace: string;
      deployment: string;
      fetchImpl?: FetchImpl;
      sleepImpl?: (ms: number) => Promise<void>;
    },
  ) {}

  private async sleep(ms: number): Promise<void> {
    if (this.options.sleepImpl) {
      await this.options.sleepImpl(ms);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async readAssignedRevision(name: string, previous: string): Promise<string | null> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const updated = await this.getDeployment(name);
      const assigned = replicaRevision(updated.metadata);
      if (assigned && assigned !== "0" && assigned !== previous) return assigned;
      if (attempt < 7) await this.sleep(200);
    }
    return null;
  }

  private get fetchImpl(): FetchImpl {
    return resolveFetch(this.options.fetchImpl);
  }

  private url(path: string): string {
    return `${this.options.apiUrl.replace(/\/$/, "")}${path}`;
  }

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= K8S_RETRY_LIMIT; attempt += 1) {
      try {
        return await this.requestOnce<T>(path, init);
      } catch (error) {
        lastError = error;
        if (attempt >= K8S_RETRY_LIMIT || !isRetryableK8sError(error)) break;
      }
    }
    if (lastError instanceof K8sApiError) throw lastError;
    throw new Error(friendlyK8sError(lastError));
  }

  private async requestOnce<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.options.token}`);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    const doFetch = this.fetchImpl;
    const response = await withTimeout((signal) =>
      doFetch(this.url(path), { ...init, headers, signal }),
    );
    if (!response.ok) {
      const text = await response.text();
      throw new K8sApiError(
        `Kubernetes API ${response.status} for ${path}: ${text.slice(0, 240)}`,
        response.status,
      );
    }
    if (response.status === 204) return undefined as T;
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      return (await response.json()) as T;
    }
    return (await response.text()) as T;
  }

  private ns(): string {
    return this.options.namespace;
  }

  private deployName(deployment?: string): string {
    return deployment || this.options.deployment;
  }

  async getDeployment(name?: string): Promise<K8sDeployment> {
    return this.request<K8sDeployment>(
      `/apis/apps/v1/namespaces/${this.ns()}/deployments/${this.deployName(name)}`,
    );
  }

  async listReplicaSets(): Promise<K8sReplicaSet[]> {
    const list = await this.request<K8sList<K8sReplicaSet>>(
      `/apis/apps/v1/namespaces/${this.ns()}/replicasets`,
    );
    return list.items ?? [];
  }

  async listPods(deployment?: string): Promise<K8sPod[]> {
    const name = this.deployName(deployment);
    const list = await this.request<K8sList<K8sPod>>(
      `/api/v1/namespaces/${this.ns()}/pods?labelSelector=${encodeURIComponent(`app=${name}`)}`,
    );
    return list.items ?? [];
  }

  async listEvents(): Promise<K8sEvent[]> {
    const list = await this.request<K8sList<K8sEvent>>(
      `/api/v1/namespaces/${this.ns()}/events`,
    );
    return list.items ?? [];
  }

  async readPodLog(podName: string, tailLines = 40): Promise<string> {
    return this.request<string>(
      `/api/v1/namespaces/${this.ns()}/pods/${podName}/log?tailLines=${tailLines}&timestamps=false`,
      { headers: { Accept: "*/*" } },
    );
  }

  async getHealth(deployment?: string): Promise<ClusterHealth> {
    const name = this.deployName(deployment);
    const [dep, pods, events, replicaSets] = await Promise.all([
      this.getDeployment(name),
      this.listPods(name),
      this.listEvents(),
      this.listReplicaSets(),
    ]);
    const replicaSet = currentReplicaSet(dep, replicaSets);
    const selected = selectCurrentPods(pods, replicaSet);
    const views = selected.current.map(podView);
    const olderServing = pods
      .filter((pod) => !selected.current.includes(pod) && !selected.terminating.includes(pod))
      .map(podView);
    const terminatingViews = selected.terminating.map(podView);
    const desired = dep.spec?.replicas ?? 0;
    const ready = views.filter((pod) => pod.ready).length;
    const serving = [...views, ...olderServing].filter((pod) => pod.ready).length;
    const health: Omit<ClusterHealth, "summary"> = {
      mode: "live",
      namespace: this.ns(),
      deployment: name,
      desiredReplicas: desired,
      readyReplicas: ready,
      availableReplicas: dep.status?.availableReplicas ?? serving,
      revision: replicaRevision(dep.metadata),
      image: containerImage(dep.spec?.template),
      healthy:
        desired > 0 &&
        ready === desired &&
        views.length >= desired &&
        views.every((pod) => pod.ready),
      pods: [...views, ...olderServing, ...terminatingViews],
      warningEvents: warningEventLines(
        events,
        name,
        [...views, ...olderServing].map((pod) => pod.name),
      ),
      terminatingPods: terminatingViews.length,
      servingReplicas: serving,
    };
    return { ...health, summary: summarizeHealth(health) };
  }

  async inspectDeploys(deployment?: string): Promise<DeployHistory> {
    const name = this.deployName(deployment);
    const [dep, replicaSets] = await Promise.all([
      this.getDeployment(name),
      this.listReplicaSets(),
    ]);
    const currentRevision = replicaRevision(dep.metadata);
    const revisions: DeployRevision[] = replicaSets
      .filter((rs) => ownedByDeployment(rs, dep))
      .map((rs) => ({
        revision: replicaRevision(rs.metadata),
        replicaSet: rs.metadata?.name ?? "unknown",
        image: containerImage(rs.spec?.template),
        replicas: rs.status?.replicas ?? rs.spec?.replicas ?? 0,
        createdAt: rs.metadata?.creationTimestamp ?? "",
        changeCause:
          rs.metadata?.annotations?.["kubernetes.io/change-cause"] ??
          dep.metadata?.annotations?.["kubernetes.io/change-cause"] ??
          "",
        current: replicaRevision(rs.metadata) === currentRevision,
      }))
      .sort((a, b) => Number(b.revision) - Number(a.revision));
    const history = { deployment: name, revisions };
    return { ...history, summary: summarizeDeploys(history) };
  }

  async readErrorLogs(deployment?: string): Promise<{ summary: string; lines: string[] }> {
    const name = this.deployName(deployment);
    const [pods, replicaSets, dep] = await Promise.all([
      this.listPods(name),
      this.listReplicaSets(),
      this.getDeployment(name),
    ]);
    const selected = selectCurrentPods(pods, currentReplicaSet(dep, replicaSets));
    const pool = selected.current.length ? selected.current : pods;
    const unhealthy = pool.filter((pod) => {
      const view = podView(pod);
      return !view.ready || view.restarts > 0 || view.phase !== "Running";
    });
    const targets = (unhealthy.length ? unhealthy : pool).slice(0, 3);
    const chunks = await Promise.all(
      targets.map(async (pod) => {
        const podName = pod.metadata?.name;
        if (!podName) return [] as string[];
        try {
          const log = await this.readPodLog(podName);
          return log
            .split("\n")
            .filter((line) => /error|fatal|panic|fail|exception|crash/i.test(line))
            .map((line) => `${podName}: ${line.trim()}`);
        } catch (error) {
          return [
            `${podName}: unable to read logs (${error instanceof Error ? error.message : "unknown error"})`,
          ];
        }
      }),
    );
    const lines = chunks.flat();
    return { summary: summarizeLogs(lines), lines: lines.slice(0, 20) };
  }

  previousReplicaSet(
    deployment: K8sDeployment,
    replicaSets: K8sReplicaSet[],
  ): K8sReplicaSet | null {
    const current = Number(replicaRevision(deployment.metadata) || "0");
    const owned = replicaSets
      .filter((rs) => ownedByDeployment(rs, deployment))
      .map((rs) => ({ rs, revision: Number(replicaRevision(rs.metadata) || "0") }))
      .filter((item) => item.revision > 0 && item.revision < current)
      .sort((a, b) => b.revision - a.revision);
    return owned[0]?.rs ?? null;
  }

  buildRollbackPatch(previous: K8sReplicaSet, fromRevision: string): Record<string, unknown> {
    const template = structuredClone(previous.spec?.template ?? {});
    if (template.metadata?.labels) {
      delete template.metadata.labels["pod-template-hash"];
    }
    return {
      metadata: {
        annotations: {
          "kubernetes.io/change-cause": `rollback to revision ${replicaRevision(previous.metadata)} from ${fromRevision}`,
        },
      },
      spec: { template },
    };
  }

  async rollback(deployment?: string): Promise<{ summary: string; revision: string }> {
    const name = this.deployName(deployment);
    const [dep, replicaSets] = await Promise.all([
      this.getDeployment(name),
      this.listReplicaSets(),
    ]);
    const previous = this.previousReplicaSet(dep, replicaSets);
    if (!previous) {
      throw new Error(`No previous ReplicaSet revision found for ${name}.`);
    }
    const fromRevision = replicaRevision(dep.metadata);
    const patch = this.buildRollbackPatch(previous, fromRevision);
    const replacement = patch as {
      metadata: { annotations: Record<string, string> };
      spec: { template: unknown };
    };
    const annotations = replacement.metadata.annotations;
    const operations = [
      { op: "replace", path: "/spec/template", value: replacement.spec.template },
      dep.metadata?.annotations
        ? {
            op: "add",
            path: "/metadata/annotations/kubernetes.io~1change-cause",
            value: annotations["kubernetes.io/change-cause"],
          }
        : { op: "add", path: "/metadata/annotations", value: annotations },
    ];
    await this.request(
      `/apis/apps/v1/namespaces/${this.ns()}/deployments/${name}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json-patch+json" },
        body: JSON.stringify(operations),
      },
    );
    const restored = replicaRevision(previous.metadata);
    const assigned = await this.readAssignedRevision(name, fromRevision);
    return {
      revision: assigned ?? "",
      summary: assigned
        ? `Restored the revision ${restored} template. Kubernetes assigned new revision ${assigned} for that rollback. Watch ready replicas climb as pods restart.`
        : `Restored the revision ${restored} template. Kubernetes is assigning a new revision for that rollback. Watch ready replicas climb as pods restart.`,
    };
  }

  async scale(
    deployment: string,
    replicas: number,
  ): Promise<{ summary: string; replicas: number }> {
    if (!Number.isInteger(replicas) || replicas < 0 || replicas > 20) {
      throw new Error("Replica count must be an integer between 0 and 20.");
    }
    const name = this.deployName(deployment);
    await this.request(`/apis/apps/v1/namespaces/${this.ns()}/deployments/${name}/scale`, {
      method: "PATCH",
      headers: { "Content-Type": "application/merge-patch+json" },
      body: JSON.stringify({ spec: { replicas } }),
    });
    return {
      replicas,
      summary: `Scaled ${name} to ${replicas} replicas.`,
    };
  }

  async injectFault(): Promise<void> {
    const name = this.options.deployment;
    const patch = {
      metadata: {
        annotations: {
          "kubernetes.io/change-cause": "fault inject checkout-api v2.0.0-rc1 missing CHECKOUT_DB_DSN",
        },
      },
      spec: {
        template: {
          metadata: {
            labels: { app: name },
          },
          spec: {
            containers: [
              {
                name,
                image: "public.ecr.aws/docker/library/busybox:1.36",
                command: [
                  "sh",
                  "-c",
                  "echo 'FATAL: missing required environment variable CHECKOUT_DB_DSN' >&2; echo 'panic: checkout-api cannot open database connection pool' >&2; exit 1",
                ],
                resources: {
                  requests: { cpu: "5m", memory: "8Mi" },
                  limits: { cpu: "25m", memory: "16Mi" },
                },
              },
            ],
          },
        },
      },
    };
    await this.request(`/apis/apps/v1/namespaces/${this.ns()}/deployments/${name}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/strategic-merge-patch+json" },
      body: JSON.stringify(patch),
    });
  }

  async resetHealthy(): Promise<void> {
    const name = this.options.deployment;
    const patch = {
      metadata: {
        annotations: {
          "kubernetes.io/change-cause": "reset checkout-api to healthy v1.4.2",
        },
      },
      spec: {
        replicas: 3,
        template: {
          metadata: {
            labels: { app: name },
          },
          spec: {
            containers: [
              {
                name,
                image: "public.ecr.aws/nginx/nginx:1.27-alpine",
                command: null,
                args: null,
                ports: [{ containerPort: 80 }],
                resources: {
                  requests: { cpu: "5m", memory: "16Mi" },
                  limits: { cpu: "50m", memory: "32Mi" },
                },
                readinessProbe: {
                  httpGet: { path: "/", port: 80 },
                  periodSeconds: 5,
                  timeoutSeconds: 3,
                  failureThreshold: 3,
                  initialDelaySeconds: 2,
                },
              },
            ],
          },
        },
      },
    };
    await this.request(`/apis/apps/v1/namespaces/${this.ns()}/deployments/${name}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/strategic-merge-patch+json" },
      body: JSON.stringify(patch),
    });
  }
}

export function createLiveClient(config: AppConfig, fetchImpl?: FetchImpl): K8sClient {
  if (!config.k8sApiUrl || !config.k8sBearerToken) {
    throw new Error("Live Kubernetes mode requires K8S_API_URL and K8S_BEARER_TOKEN.");
  }
  return new K8sClient({
    apiUrl: config.k8sApiUrl,
    token: config.k8sBearerToken,
    namespace: config.k8sNamespace,
    deployment: config.k8sDeployment,
    fetchImpl,
  });
}
