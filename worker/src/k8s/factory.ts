import type { AppConfig } from "../config";
import type { Env } from "../env";
import { createLiveClient } from "./client";
import { SandboxK8sClient, type SandboxCluster } from "./sandbox";
import type { ClusterClient } from "./types";

export function controlStub(env: Env) {
  return env.CONTROL_PLANE.get(env.CONTROL_PLANE.idFromName("control"));
}

export async function createClusterClient(
  env: Env,
  config: AppConfig,
): Promise<ClusterClient> {
  if (config.k8sMode === "live") {
    return createLiveClient(config);
  }
  const stub = controlStub(env) as DurableObjectStub & {
    getSandbox(namespace: string, deployment: string): Promise<SandboxCluster>;
    setSandbox(cluster: SandboxCluster): Promise<void>;
  };
  return new SandboxK8sClient({
    get: () => stub.getSandbox(config.k8sNamespace, config.k8sDeployment),
    set: (cluster) => stub.setSandbox(cluster),
  });
}
