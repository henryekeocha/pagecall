import { describe, expect, it } from "vitest";
import { summarizeHealth } from "../src/k8s/summarize";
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
  });

  it("keeps plural grammar for zero or many failing pods", () => {
    expect(summarizeHealth(unhealthy(0))).toContain("0 pods are failing");
    expect(summarizeHealth(unhealthy(3))).toContain("3 pods are failing");
  });
});
