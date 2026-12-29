import { describe, expect, it } from "vitest";
import { createHealthySandbox, injectSandboxFault, MemorySandboxStore, SandboxK8sClient } from "../src/k8s/sandbox";
import { executeTool } from "../src/tools/execute";
import { extractPin, verifyPin } from "../src/tools/pin";

function runtime(pin: string) {
  const store = new MemorySandboxStore(injectSandboxFault(createHealthySandbox()));
  const cluster = new SandboxK8sClient(store);
  const guardrails: Array<{ allowed: boolean; detail: string }> = [];
  return {
    store,
    cluster,
    guardrails,
    runtime: {
      pin,
      cluster,
      defaultDeployment: "checkout-api",
      callerPhone: "+15555550100",
      sendPostmortem: async () => ({ summary: "sms skipped", skipped: true }),
      onGuardrail: (event: { allowed: boolean; detail: string }) => {
        guardrails.push(event);
      },
      onEscalate: () => undefined,
    },
  };
}

describe("verbal PIN guardrail", () => {
  it("extracts spoken and keypad PINs", () => {
    expect(extractPin("the pin is 4 8 2 1")).toBe("4821");
    expect(extractPin("four eight two one")).toBe("4821");
    expect(extractPin("4821")).toBe("4821");
    expect(extractPin("7 5 2 6")).toBe("7526");
    expect(extractPin("seven five two six")).toBe("7526");
    expect(extractPin("7-5-2-6")).toBe("7526");
  });

  it("rejects a missing PIN", () => {
    const check = verifyPin("", "4821");
    expect(check.ok).toBe(false);
    expect(check.reason).toBe("missing");
  });

  it("rejects a wrong PIN", () => {
    const check = verifyPin("0000", "4821");
    expect(check.ok).toBe(false);
    expect(check.reason).toBe("mismatch");
  });

  it("allows the exact PIN", () => {
    expect(verifyPin("4821", "4821").ok).toBe(true);
  });

  it("blocks rollback when the PIN is missing or wrong", async () => {
    const ctx = runtime("4821");
    const missing = await executeTool("rollback_deployment", { deployment: "checkout-api" }, ctx.runtime);
    const wrong = await executeTool(
      "rollback_deployment",
      { deployment: "checkout-api", pin: "1111" },
      ctx.runtime,
    );
    expect(missing.ok).toBe(false);
    expect(wrong.ok).toBe(false);
    expect(missing.summary).toMatch(/PIN/);
    expect((await ctx.cluster.getHealth()).healthy).toBe(false);
    expect(ctx.guardrails.every((event) => event.allowed === false)).toBe(true);
  });

  it("allows rollback when the exact PIN is provided", async () => {
    const ctx = runtime("4821");
    const result = await executeTool(
      "rollback_deployment",
      { deployment: "checkout-api", pin: "4821" },
      ctx.runtime,
    );
    expect(result.ok).toBe(true);
    expect((await ctx.cluster.getHealth()).healthy).toBe(true);
    expect(ctx.guardrails[0]?.allowed).toBe(true);
  });

  it("blocks scale without a matching PIN", async () => {
    const ctx = runtime("4821");
    const result = await executeTool(
      "scale_deployment",
      { deployment: "checkout-api", replicas: 5, pin: "9999" },
      ctx.runtime,
    );
    expect(result.ok).toBe(false);
    expect((await ctx.cluster.getHealth()).desiredReplicas).toBe(3);
  });
});
