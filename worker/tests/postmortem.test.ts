import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config";
import { createHealthySandbox, MemorySandboxStore, SandboxK8sClient } from "../src/k8s/sandbox";
import { executeTool } from "../src/tools/execute";
import { sendSms } from "../src/twilio/rest";

const smsConfig: AppConfig = {
  publicBaseUrl: "https://pagecall.example",
  k8sMode: "sandbox",
  k8sNamespace: "incident-demo",
  k8sDeployment: "checkout-api",
  k8sApiUrl: "",
  k8sBearerToken: "",
  twilioValidateSignature: false,
  maxCallDurationSec: 300,
  postmortemSmsEnabled: false,
  llmProvider: "demo",
  llmModel: "",
  ttsProvider: "",
  ttsVoice: "",
  allowedPhoneNumbers: [],
  rateLimitTriggerPerHour: 12,
  rateLimitCallsPerHour: 6,
  twilioAccountSid: "ACtest",
  twilioAuthToken: "token",
  twilioPhoneNumber: "+15555550100",
  openaiApiKey: "",
  anthropicApiKey: "",
  triggerApiKey: "",
  simulatorSecret: "",
};

describe("postmortem logging", () => {
  it("skips SMS without leaking the internal flag name", async () => {
    const result = await sendSms({
      config: smsConfig,
      to: "+15555550199",
      body: "checkout-api recovered",
      fetchImpl: async () => {
        throw new Error("SMS should not be attempted");
      },
    });
    expect(result).toEqual({ skipped: true, reason: "SMS delivery is disabled" });
    expect(JSON.stringify(result)).not.toMatch(/POSTMORTEM_SMS_ENABLED/);
  });

  it("returns a War Room log confirmation from the postmortem tool", async () => {
    const store = new MemorySandboxStore(createHealthySandbox());
    const cluster = new SandboxK8sClient(store);
    const result = await executeTool(
      "send_postmortem_sms",
      { summary: "checkout-api recovered after rollback. POSTMORTEM_SMS_ENABLED is false." },
      {
        pin: "4821",
        cluster,
        defaultDeployment: "checkout-api",
        callerPhone: "+15555550100",
        sendPostmortem: async (summary) => {
          expect(summary).not.toMatch(/POSTMORTEM_SMS_ENABLED/);
          return { summary: "Postmortem summary logged in the War Room.", skipped: true };
        },
        onGuardrail: () => undefined,
        onEscalate: () => undefined,
      },
    );
    expect(result.ok).toBe(true);
    expect(result.summary).toBe("Postmortem summary logged in the War Room.");
    expect(result.summary).not.toMatch(/SMS is disabled|POSTMORTEM_SMS_ENABLED/);
  });

  it("redacts internal configuration names from escalation reasons", async () => {
    const store = new MemorySandboxStore(createHealthySandbox());
    const cluster = new SandboxK8sClient(store);
    let recorded = "";
    const result = await executeTool(
      "escalate_to_human",
      { reason: "Postmortem SMS was skipped because POSTMORTEM_SMS_ENABLED is false." },
      {
        pin: "4821",
        cluster,
        defaultDeployment: "checkout-api",
        callerPhone: "+15555550100",
        lastCallerText: "Please escalate this to a person.",
        sendPostmortem: async () => ({ summary: "logged", skipped: true }),
        onGuardrail: () => undefined,
        onEscalate: (record) => {
          recorded = record.reason;
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(recorded).not.toMatch(/POSTMORTEM_SMS_ENABLED/);
    expect(result.summary).not.toMatch(/POSTMORTEM_SMS_ENABLED/);
    expect(result.summary).toMatch(/cannot page a person directly yet/);
  });

  it("refuses escalation when the caller did not clearly ask for a person", async () => {
    const store = new MemorySandboxStore(createHealthySandbox());
    const cluster = new SandboxK8sClient(store);
    let escalated = false;
    const result = await executeTool(
      "escalate_to_human",
      { reason: "Follow-up items remain." },
      {
        pin: "4821",
        cluster,
        defaultDeployment: "checkout-api",
        callerPhone: "+15555550100",
        lastCallerText: "Yes, please recheck health.",
        sendPostmortem: async () => ({ summary: "logged", skipped: true }),
        onGuardrail: () => undefined,
        onEscalate: () => {
          escalated = true;
        },
      },
    );
    expect(result.ok).toBe(false);
    expect(escalated).toBe(false);
    expect(result.summary).toMatch(/No human has been notified/);
  });

  it("accepts log_postmortem as the War Room logging tool", async () => {
    const store = new MemorySandboxStore(createHealthySandbox());
    const cluster = new SandboxK8sClient(store);
    const result = await executeTool(
      "log_postmortem",
      { summary: "checkout-api recovered after rollback." },
      {
        pin: "4821",
        cluster,
        defaultDeployment: "checkout-api",
        callerPhone: "+15555550100",
        sendPostmortem: async () => ({ summary: "Postmortem summary logged in the War Room.", skipped: true }),
        onGuardrail: () => undefined,
        onEscalate: () => undefined,
      },
    );
    expect(result.ok).toBe(true);
    expect(result.summary).toBe("Postmortem summary logged in the War Room.");
  });
});
