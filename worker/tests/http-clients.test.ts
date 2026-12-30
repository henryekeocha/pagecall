import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config";
import { unboundFetch, type FetchImpl } from "../src/fetch";
import { K8sClient } from "../src/k8s/client";
import { AnthropicClient, DEFAULT_ANTHROPIC_MODEL } from "../src/llm/anthropic";
import { OpenAiClient } from "../src/llm/openai";
import { hangupCall, placeOutboundCall, sendSms } from "../src/twilio/rest";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function recordingFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response,
): { fetchImpl: FetchImpl; receivers: unknown[]; calls: Array<[RequestInfo | URL, RequestInit | undefined]> } {
  const receivers: unknown[] = [];
  const calls: Array<[RequestInfo | URL, RequestInit | undefined]> = [];
  const fetchImpl: FetchImpl = async function (this: unknown, input, init) {
    receivers.push(this);
    calls.push([input, init]);
    return handler(input, init);
  };
  return { fetchImpl, receivers, calls };
}

const twilioConfig: AppConfig = {
  publicBaseUrl: "https://pagecall.example",
  k8sMode: "sandbox",
  k8sNamespace: "incident-demo",
  k8sDeployment: "checkout-api",
  k8sApiUrl: "",
  k8sBearerToken: "",
  twilioValidateSignature: false,
  maxCallDurationSec: 300,
  postmortemSmsEnabled: true,
  llmProvider: "anthropic",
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
  anthropicApiKey: "key",
  triggerApiKey: "",
  simulatorSecret: "",
};

describe("HTTP clients on Cloudflare Workers", () => {
  it("calls the default fetch wrapper without binding this to a class instance", async () => {
    const original = globalThis.fetch;
    const receivers: unknown[] = [];
    globalThis.fetch = async function (this: unknown) {
      receivers.push(this);
      return new Response("ok");
    } as typeof fetch;
    try {
      const holder = { fetchImpl: unboundFetch };
      const response = await holder.fetchImpl("https://example.test/health");
      expect(await response.text()).toBe("ok");
      expect(receivers).toHaveLength(1);
      expect(receivers[0]).not.toBe(holder);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("invokes Anthropic fetchImpl detached, omits temperature, and defaults to claude-haiku-5-5", async () => {
    const { fetchImpl, receivers, calls } = recordingFetch(() =>
      sseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
      ]),
    );
    const client = new AnthropicClient("key", "", fetchImpl);
    const tokens: string[] = [];
    for await (const event of client.stream({
      messages: [{ role: "user", content: "status" }],
    })) {
      if (event.type === "token") tokens.push(event.token);
    }
    expect(tokens).toEqual(["ok"]);
    expect(receivers).toEqual([undefined]);
    const payload = JSON.parse(String(calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(payload.model).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(payload.model).toBe("claude-haiku-5-5");
    expect(payload).not.toHaveProperty("temperature");
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.max_tokens).toBe(1200);
  });

  it("reports an Anthropic max_tokens stop reason", async () => {
    const { fetchImpl } = recordingFetch(() =>
      sseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"The pod is failing."}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\n',
      ]),
    );
    const client = new AnthropicClient("key", "", fetchImpl);
    const events: string[] = [];
    for await (const event of client.stream({
      messages: [{ role: "user", content: "status" }],
    })) {
      events.push(event.type === "done" ? `done:${event.stopReason ?? ""}` : event.type);
    }
    expect(events).toContain("done:max_tokens");
  });

  it("invokes OpenAI fetchImpl with this === undefined", async () => {
    const { fetchImpl, receivers } = recordingFetch(() =>
      sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]),
    );
    const client = new OpenAiClient("key", "", fetchImpl);
    const tokens: string[] = [];
    for await (const event of client.stream({
      messages: [{ role: "user", content: "status" }],
    })) {
      if (event.type === "token") tokens.push(event.token);
    }
    expect(tokens).toEqual(["ok"]);
    expect(receivers).toEqual([undefined]);
  });

  it("invokes Kubernetes fetchImpl with this === undefined", async () => {
    const { fetchImpl, receivers } = recordingFetch(() =>
      jsonResponse({
        metadata: { name: "checkout-api" },
        spec: { replicas: 3, template: { spec: { containers: [] } } },
        status: { readyReplicas: 3, availableReplicas: 3 },
      }),
    );
    const client = new K8sClient({
      apiUrl: "https://k8s.example",
      token: "token",
      namespace: "incident-demo",
      deployment: "checkout-api",
      fetchImpl,
    });
    const deployment = await client.getDeployment();
    expect(deployment.metadata?.name).toBe("checkout-api");
    expect(receivers.length).toBeGreaterThan(0);
    expect(receivers.every((value) => value === undefined)).toBe(true);
  });

  it("invokes Twilio REST fetchImpl with this === undefined", async () => {
    const { fetchImpl, receivers } = recordingFetch((input) => {
      if (String(input).includes("/Calls.json") || String(input).includes("/Messages.json")) {
        return jsonResponse({ sid: "SM123" });
      }
      return jsonResponse({ sid: "CA123" });
    });
    await placeOutboundCall({
      config: twilioConfig,
      to: "+15555550199",
      incidentId: "inc-1",
      fetchImpl,
    });
    await sendSms({
      config: twilioConfig,
      to: "+15555550199",
      body: "postmortem",
      fetchImpl,
    });
    await hangupCall(twilioConfig, "CA123", fetchImpl);
    expect(receivers).toHaveLength(3);
    expect(receivers.every((value) => value === undefined)).toBe(true);
  });
});
