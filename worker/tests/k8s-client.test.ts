import { describe, expect, it, vi } from "vitest";
import { K8sClient } from "../src/k8s/client";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const deployment = {
  metadata: {
    name: "checkout-api",
    uid: "dep-1",
    annotations: { "deployment.kubernetes.io/revision": "2" },
  },
  spec: {
    replicas: 3,
    template: { spec: { containers: [{ name: "checkout-api", image: "checkout-api:v2.0.0-rc1" }] } },
  },
  status: { readyReplicas: 0, availableReplicas: 0 },
};

const replicaSets = {
  items: [
    {
      metadata: {
        name: "checkout-api-v1",
        creationTimestamp: "2026-12-20T00:00:00Z",
        annotations: {
          "deployment.kubernetes.io/revision": "1",
          "kubernetes.io/change-cause": "release v1.4.2",
        },
        ownerReferences: [{ kind: "Deployment", name: "checkout-api", uid: "dep-1" }],
        labels: { app: "checkout-api", "pod-template-hash": "aaa" },
      },
      spec: {
        replicas: 0,
        template: {
          metadata: { labels: { app: "checkout-api", "pod-template-hash": "aaa" } },
          spec: { containers: [{ name: "checkout-api", image: "checkout-api:v1.4.2" }] },
        },
      },
      status: { replicas: 0 },
    },
    {
      metadata: {
        name: "checkout-api-v2",
        creationTimestamp: "2026-12-22T00:00:00Z",
        annotations: {
          "deployment.kubernetes.io/revision": "2",
          "kubernetes.io/change-cause": "release v2.0.0-rc1",
        },
        ownerReferences: [{ kind: "Deployment", name: "checkout-api", uid: "dep-1" }],
      },
      spec: {
        replicas: 3,
        template: { spec: { containers: [{ name: "checkout-api", image: "checkout-api:v2.0.0-rc1" }] } },
      },
      status: { replicas: 3 },
    },
  ],
};

describe("Kubernetes API client", () => {
  it("reads deployments, pods, and events for cluster health", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/deployments/checkout-api")) return jsonResponse(deployment);
      if (url.includes("/pods?")) {
        return jsonResponse({
          items: [
            {
              metadata: { name: "checkout-api-v2-abc" },
              status: {
                phase: "Running",
                containerStatuses: [
                  { ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff" } } },
                ],
              },
            },
          ],
        });
      }
      if (url.endsWith("/replicasets")) {
        return jsonResponse({ items: [] });
      }
      if (url.endsWith("/events")) {
        return jsonResponse({
          items: [
            {
              type: "Warning",
              reason: "BackOff",
              message: "Back-off restarting failed container",
              involvedObject: { name: "checkout-api-v2-abc" },
            },
          ],
        });
      }
      return jsonResponse({ message: url }, 404);
    });

    const client = new K8sClient({
      apiUrl: "https://k8s.example",
      token: "token",
      namespace: "incident-demo",
      deployment: "checkout-api",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const health = await client.getHealth();
    expect(health.healthy).toBe(false);
    expect(health.readyReplicas).toBe(0);
    expect(health.pods[0]?.reason).toBe("CrashLoopBackOff");
    expect(health.warningEvents[0]).toMatch(/BackOff/);
    expect(fetchImpl).toHaveBeenCalled();
    const firstCall = fetchImpl.mock.calls[0];
    expect(String(firstCall?.[0])).toContain("/apis/apps/v1/namespaces/incident-demo/deployments/checkout-api");
  });

  it("rolls back by patching the deployment to the previous ReplicaSet template", async () => {
    let patched = false;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/deployments/checkout-api") && (!init?.method || init.method === "GET")) {
        return jsonResponse(
          patched
            ? {
                ...deployment,
                metadata: {
                  ...deployment.metadata,
                  annotations: { "deployment.kubernetes.io/revision": "3" },
                },
              }
            : deployment,
        );
      }
      if (url.endsWith("/replicasets")) return jsonResponse(replicaSets);
      if (url.endsWith("/deployments/checkout-api") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Array<{
          op: string;
          path: string;
          value: { spec: { containers: Array<{ image: string; command?: string[] }> }; metadata: { labels: Record<string, string> } };
        }>;
        expect(new Headers(init.headers).get("Content-Type")).toBe("application/json-patch+json");
        const replacement = body.find((operation) => operation.path === "/spec/template");
        expect(replacement?.op).toBe("replace");
        expect(replacement?.value.spec.containers[0]?.image).toBe("checkout-api:v1.4.2");
        expect(replacement?.value.spec.containers[0]?.command).toBeUndefined();
        expect(replacement?.value.metadata.labels["pod-template-hash"]).toBeUndefined();
        patched = true;
        return jsonResponse({
          metadata: {
            name: "checkout-api",
            annotations: { "deployment.kubernetes.io/revision": "3" },
          },
        });
      }
      return jsonResponse({ message: url }, 404);
    });

    const client = new K8sClient({
      apiUrl: "https://k8s.example",
      token: "token",
      namespace: "incident-demo",
      deployment: "checkout-api",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await client.rollback("checkout-api");
    expect(result.revision).toBe("3");
    expect(result.summary).toMatch(/last good version/);
    expect(result.summary).toMatch(/revision 3/);
    expect(result.summary).not.toMatch(/Kubernetes/);
    const patchCall = fetchImpl.mock.calls.find((call) => (call[1] as RequestInit | undefined)?.method === "PATCH");
    expect(patchCall).toBeTruthy();
    expect((patchCall?.[1] as RequestInit).headers).toBeTruthy();
  });

  it("re-reads the deployment until Kubernetes assigns the new rollback revision", async () => {
    let patched = false;
    let readsAfterPatch = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/deployments/checkout-api") && (!init?.method || init.method === "GET")) {
        if (!patched) return jsonResponse(deployment);
        readsAfterPatch += 1;
        return jsonResponse({
          ...deployment,
          metadata: {
            ...deployment.metadata,
            annotations: {
              "deployment.kubernetes.io/revision": readsAfterPatch < 2 ? "2" : "3",
            },
          },
        });
      }
      if (url.endsWith("/replicasets")) return jsonResponse(replicaSets);
      if (url.endsWith("/deployments/checkout-api") && init?.method === "PATCH") {
        patched = true;
        return jsonResponse({
          metadata: {
            name: "checkout-api",
            annotations: { "deployment.kubernetes.io/revision": "2" },
          },
        });
      }
      return jsonResponse({ message: url }, 404);
    });
    const client = new K8sClient({
      apiUrl: "https://k8s.example",
      token: "token",
      namespace: "incident-demo",
      deployment: "checkout-api",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => undefined,
    });
    const result = await client.rollback("checkout-api");
    expect(result.revision).toBe("3");
    expect(result.summary).toMatch(/last good version/);
    expect(result.summary).toMatch(/revision 3/);
    expect(result.summary).not.toMatch(/new revision 2/);
  });

  it("omits the new revision number when Kubernetes has not assigned one yet", async () => {
    let patched = false;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/deployments/checkout-api") && (!init?.method || init.method === "GET")) {
        return jsonResponse(deployment);
      }
      if (url.endsWith("/replicasets")) return jsonResponse(replicaSets);
      if (url.endsWith("/deployments/checkout-api") && init?.method === "PATCH") {
        patched = true;
        return jsonResponse(deployment);
      }
      return jsonResponse({ message: url }, 404);
    });
    const client = new K8sClient({
      apiUrl: "https://k8s.example",
      token: "token",
      namespace: "incident-demo",
      deployment: "checkout-api",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => undefined,
    });
    const result = await client.rollback("checkout-api");
    expect(patched).toBe(true);
    expect(result.revision).toBe("");
    expect(result.summary).toMatch(/last good version/);
    expect(result.summary).not.toMatch(/revision 2/);
  });

  it("scales through the deployments/scale subresource", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toContain("/deployments/checkout-api/scale");
      expect(init?.method).toBe("PATCH");
      expect(JSON.parse(String(init?.body))).toEqual({ spec: { replicas: 5 } });
      return jsonResponse({ spec: { replicas: 5 } });
    });

    const client = new K8sClient({
      apiUrl: "https://k8s.example",
      token: "token",
      namespace: "incident-demo",
      deployment: "checkout-api",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await client.scale("checkout-api", 5);
    expect(result.replicas).toBe(5);
  });
  it("reads plain-text pod logs with an accepted content negotiation header", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("Accept")).toBe("*/*");
      return new Response("FATAL: missing CHECKOUT_DB_DSN", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    });
    const client = new K8sClient({
      apiUrl: "https://k8s.example",
      token: "token",
      namespace: "incident-demo",
      deployment: "checkout-api",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.readPodLog("checkout-api-v2-abc")).resolves.toContain("CHECKOUT_DB_DSN");
  });
});
