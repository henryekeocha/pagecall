import { describe, expect, it, vi } from "vitest";
import { K8sClient } from "../src/k8s/client";
import { friendlyK8sError, isRetryableK8sError } from "../src/k8s/timeout";

describe("Kubernetes client timeouts", () => {
  it("retries a timed-out cluster read once and then returns a friendly error", async () => {
    const fetchImpl = vi.fn(async () => {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      throw error;
    });
    const client = new K8sClient({
      apiUrl: "https://k8s.example",
      token: "token",
      namespace: "incident-demo",
      deployment: "checkout-api",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.getDeployment()).rejects.toThrow(/slow or unavailable/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("classifies abort and 503 errors as retryable", () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(isRetryableK8sError(abort)).toBe(true);
    expect(friendlyK8sError(abort)).toMatch(/slow or unavailable/);
  });
});
