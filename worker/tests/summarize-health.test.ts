import { describe, expect, it } from "vitest";
import {
  selectCurrentPods,
  summarizeHealth,
  warningEventLines,
} from "../src/k8s/summarize";
import type { K8sPod, K8sReplicaSet } from "../src/k8s/types";
import type { ClusterHealth } from "../src/types";

function unhealthy(failing: number): Omit<ClusterHealth, "summary"> {
  return {
    mode: "sandbox",
    namespace: "incident-demo",
    deployment: "checkout-api",
    desiredReplicas: 3,
    readyReplicas: 3 - failing,
    availableReplicas: 3 - failing,
    revision: "7",
    image: "checkout-api:v2.0.0-rc1",
    healthy: false,
    pods: Array.from({ length: 3 }, (_, index) => ({
      name: `checkout-api-${index}`,
      phase: "Running",
      ready: index >= failing,
      restarts: index < failing ? 3 : 0,
      reason: index < failing ? "CrashLoopBackOff" : undefined,
    })),
    warningEvents: [],
  };
}

describe("cluster health summaries", () => {
  it("uses singular grammar when one pod is failing", () => {
    expect(summarizeHealth(unhealthy(1))).toContain("1 pod is failing");
    expect(summarizeHealth(unhealthy(1))).not.toContain("1 pods are failing");
    expect(summarizeHealth({ ...unhealthy(1), readyReplicas: 2 })).toContain("3 restarts");
  });

  it("uses singular restart grammar", () => {
    const health = unhealthy(1);
    health.pods[0]!.restarts = 1;
    expect(summarizeHealth(health)).toContain("1 restart");
    expect(summarizeHealth(health)).not.toContain("1 restarts");
  });

  it("reports older serving pods during a rolling fault", () => {
    const summary = summarizeHealth({
      ...unhealthy(1),
      readyReplicas: 0,
      servingReplicas: 2,
      revision: "17",
    });
    expect(summary).toContain("2 older pods are still serving");
    expect(summary).toContain("1 pod is failing to start");
    expect(summary).not.toContain("has 1 pod is failing");
    expect(summary).not.toContain("0 of 3 current replicas are ready");
  });

  it("keeps plural grammar for zero or many failing pods", () => {
    expect(summarizeHealth(unhealthy(0))).toContain("0 pods are failing");
    expect(summarizeHealth(unhealthy(3))).toContain("3 pods are failing");
  });

  it("does not mention shutting down pods after they are gone", () => {
    const summary = summarizeHealth({
      ...unhealthy(0),
      healthy: true,
      readyReplicas: 3,
      terminatingPods: 0,
    });
    expect(summary).not.toMatch(/shutting down/);
    expect(summary).toContain("All 3 replicas are ready");
    expect(summary).not.toContain("3 of 3");
  });

  it("does not treat terminating leftover pods as current failures", () => {
    const replicaSet: K8sReplicaSet = {
      metadata: {
        name: "checkout-api-new",
        uid: "rs-new",
        labels: { "pod-template-hash": "newhash" },
      },
    };
    const pods: K8sPod[] = [
      {
        metadata: {
          name: "checkout-api-new-1",
          labels: { "pod-template-hash": "newhash" },
          ownerReferences: [{ kind: "ReplicaSet", name: "checkout-api-new", uid: "rs-new" }],
        },
        status: { phase: "Running", containerStatuses: [{ ready: true, restartCount: 0 }] },
      },
      {
        metadata: {
          name: "checkout-api-old-1",
          deletionTimestamp: "2026-12-28T04:04:40Z",
          labels: { "pod-template-hash": "oldhash" },
        },
        status: {
          phase: "Running",
          containerStatuses: [{ ready: false, restartCount: 4, state: { waiting: { reason: "CrashLoopBackOff" } } }],
        },
      },
    ];
    const selected = selectCurrentPods(pods, replicaSet);
    expect(selected.current).toHaveLength(1);
    expect(selected.terminating).toHaveLength(1);
    expect(
      summarizeHealth({
        ...unhealthy(0),
        healthy: true,
        readyReplicas: 3,
        terminatingPods: 1,
      }),
    ).toContain("still shutting down");
  });

  it("keeps warning events for current pods only", () => {
    const lines = warningEventLines(
      [
        {
          type: "Warning",
          reason: "Unhealthy",
          message: "Readiness probe failed",
          involvedObject: { name: "checkout-api-old-1" },
        },
        {
          type: "Warning",
          reason: "BackOff",
          message: "Back-off restarting failed container",
          involvedObject: { name: "checkout-api-new-1" },
        },
      ],
      "checkout-api",
      ["checkout-api-new-1"],
    );
    expect(lines).toEqual(["BackOff: Back-off restarting failed container"]);
  });
});
