import { describe, expect, it } from "vitest";
import { sanitizeForSpeech, sanitizeSpeechDelta } from "../src/llm/prompt";
import type { LlmClient, LlmStreamEvent, LlmStreamRequest } from "../src/llm/types";
import { parseRelayMessage, textToken } from "../src/twilio/protocol";
import { ConversationSession } from "../src/twilio/session";
import { buildConversationRelayTwiml } from "../src/twilio/twiml";
import { loadConfig } from "../src/config";
import type { Env } from "../src/env";
import { createHealthySandbox, SandboxK8sClient, MemorySandboxStore } from "../src/k8s/sandbox";

class SlowClient implements LlmClient {
  readonly provider = "demo" as const;
  aborted = false;
  tokensYielded = 0;

  async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
    const tokens = ["Checkout ", "API ", "is ", "failing."];
    for (const token of tokens) {
      if (request.signal?.aborted) {
        this.aborted = true;
        return;
      }
      this.tokensYielded += 1;
      yield { type: "token", token };
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    if (request.signal?.aborted) {
      this.aborted = true;
      return;
    }
    yield { type: "done" };
  }
}

class ScriptedSpeechClient implements LlmClient {
  readonly provider = "anthropic" as const;

  constructor(private readonly tokens: string[]) {}

  async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
    for (const token of this.tokens) {
      yield { type: "token", token };
    }
    yield { type: "done" };
  }
}

function spokenRelayText(sent: unknown[]): string {
  return sent
    .filter((item): item is { type: string; token: string; last: boolean } => {
      return Boolean(item && typeof item === "object" && (item as { type?: string }).type === "text");
    })
    .filter((item) => item.last !== true)
    .map((item) => item.token)
    .join("");
}

function hooks(sent: unknown[]) {
  const store = new MemorySandboxStore(createHealthySandbox());
  const cluster = new SandboxK8sClient(store);
  return {
    sendRelay: (payload: unknown) => {
      sent.push(payload);
    },
    onTranscript: () => undefined,
    onBargeIn: () => undefined,
    onTool: () => undefined,
    onSetup: () => undefined,
    toolRuntime: () => ({
      pin: "4821",
      cluster,
      defaultDeployment: "checkout-api",
      callerPhone: "+15555550100",
      sendPostmortem: async () => ({ summary: "skipped", skipped: true }),
      onGuardrail: () => undefined,
      onEscalate: () => undefined,
    }),
    systemPrompt: () => "You are an SRE.",
  };
}

describe("ConversationRelay protocol", () => {
  it("parses setup, prompt, interrupt, dtmf, and error events", () => {
    expect(parseRelayMessage(JSON.stringify({ type: "setup", callSid: "CA123", from: "+1555" }))).toMatchObject({
      type: "setup",
      callSid: "CA123",
    });
    expect(
      parseRelayMessage(JSON.stringify({ type: "prompt", voicePrompt: "status please", last: true })),
    ).toMatchObject({ type: "prompt", voicePrompt: "status please", last: true });
    expect(
      parseRelayMessage(
        JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Checkout API", durationUntilInterruptMs: 420 }),
      ),
    ).toMatchObject({ type: "interrupt", utteranceUntilInterrupt: "Checkout API" });
    expect(parseRelayMessage(JSON.stringify({ type: "dtmf", digit: "4" }))).toMatchObject({
      type: "dtmf",
      digit: "4",
    });
    expect(parseRelayMessage(JSON.stringify({ type: "error", description: "boom" }))).toMatchObject({
      type: "error",
    });
  });

  it("emits ConversationRelay text tokens", () => {
    expect(textToken("Ready.", false)).toEqual({
      type: "text",
      token: "Ready.",
      last: false,
      interruptible: true,
    });
  });

  it("returns TwiML with barge-in enabled and a wss ConversationRelay URL", () => {
    const config = loadConfig({
      PUBLIC_BASE_URL: "https://commander.example.workers.dev",
    } as Env);
    const twiml = buildConversationRelayTwiml({
      config,
      incidentId: "INC-1",
      greeting: "Incident commander on the line.",
    });
    expect(twiml).toContain("<ConversationRelay");
    expect(twiml).toContain('interruptible="any"');
    expect(twiml).toContain('interruptSensitivity="high"');
    expect(twiml).toContain('reportInputDuringAgentSpeech="any"');
    expect(twiml).toContain('url="wss://commander.example.workers.dev/ws/call/INC-1"');
    expect(twiml).toContain("welcomeGreeting=");
    expect(twiml).toContain('transcriptionProvider="Deepgram"');
    expect(twiml).toContain('speechModel="flux"');
    expect(twiml).not.toContain("speechTimeout=");
    expect(twiml).toContain('eotThreshold="0.8"');
    expect(twiml).toContain('deepgramSmartFormat="true"');
    expect(twiml).toContain("checkout-api");
    expect(twiml).toContain("CrashLoopBackOff");
    expect(twiml).not.toContain("cut to the chase");
    expect(twiml).toContain("crash looping");
    expect(twiml).toContain("error logs");
    expect(twiml).toContain('echoPromptFiltering="true"');
    expect(twiml).toContain('welcomeGreetingInterruptible="dtmf"');
    expect(twiml).toContain('ignoreBackchannel="true"');
  });

  it("acknowledges before silent tool calls and keeps sentence spacing", async () => {
    class ToolThenSpeak implements LlmClient {
      readonly provider = "demo" as const;
      hop = 0;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        this.hop += 1;
        if (this.hop === 1) {
          yield {
            type: "tool_calls",
            calls: [{ id: "t1", name: "get_cluster_health", arguments: {} }],
          };
          yield { type: "done" };
          return;
        }
        yield { type: "token", token: "Checkout API is healthy." };
        yield { type: "done" };
      }
    }
    const sent: unknown[] = [];
    const session = new ConversationSession(new ToolThenSpeak(), hooks(sent));
    await session.handle({
      type: "prompt",
      voicePrompt: "What is the status of checkout-api?",
      last: true,
    });
    expect(spokenRelayText(sent)).not.toMatch(/I'll check|Looking at the|pull the incident/);
    expect(spokenRelayText(sent)).toMatch(/Checkout API is healthy/);
  });

  it("ends a recovery reply by saying the postmortem is saved", async () => {
    class RecoveryReply implements LlmClient {
      readonly provider = "anthropic" as const;
      hop = 0;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        this.hop += 1;
        if (this.hop === 1) {
          yield {
            type: "tool_calls",
            calls: [{ id: "r1", name: "rollback_deployment", arguments: { pin: "4821" } }],
          };
          yield { type: "done" };
          return;
        }
        if (this.hop === 2) {
          yield {
            type: "tool_calls",
            calls: [{ id: "p1", name: "log_postmortem", arguments: { summary: "Recovered after rollback." } }],
          };
          yield { type: "done" };
          return;
        }
        yield {
          type: "token",
          token: "Checkout-api is healthy on all 3 replicas. The older pods are serving again.",
        };
        yield { type: "done" };
      }
    }
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    const sessionHooks = hooks(sent);
    await sessionHooks.toolRuntime().cluster.injectFault();
    const session = new ConversationSession(new RecoveryReply(), {
      ...sessionHooks,
      onTranscript: (role, text, extra) => {
        if (role === "agent" && text && !extra?.partial) transcripts.push(text);
      },
    });
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await session.handle({ type: "prompt", voicePrompt: "The confirmation PIN is 4821.", last: true });
    const spoken = spokenRelayText(sent).replace(/\s+/g, " ").trim();
    const answer = spoken.replace(/^PIN confirmed, rolling back now\.\s*/i, "");
    expect(spoken).toBe(transcripts.at(-1));
    expect(answer).toMatch(/saved the postmortem in the War Room/i);
    expect(answer.split(/(?<=[.!?])\s+/).filter(Boolean).length).toBeLessThanOrEqual(2);
  });

  it("caps the spoken rollback result after a correct PIN", async () => {
    class PinResult implements LlmClient {
      readonly provider = "anthropic" as const;
      hop = 0;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        this.hop += 1;
        if (this.hop === 1) {
          yield {
            type: "tool_calls",
            calls: [{ id: "r1", name: "rollback_deployment", arguments: { pin: "4821" } }],
          };
          yield { type: "done" };
          return;
        }
        yield {
          type: "token",
          token:
            "Rollback is done. checkout-api is healthy. All 3 replicas are ready. The postmortem is saved in the War Room.",
        };
        yield { type: "done" };
      }
    }
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(new PinResult(), {
      ...hooks(sent),
      onTranscript: (role, text, extra) => {
        if (role === "agent" && text && !extra?.partial) transcripts.push(text);
      },
    });
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await session.handle({ type: "prompt", voicePrompt: "The confirmation PIN is 4821.", last: true });
    const spoken = spokenRelayText(sent).replace(/\s+/g, " ").trim();
    const answer = spoken.replace(/^PIN confirmed, rolling back now\.\s*/i, "");
    expect(spoken).toBe(transcripts.at(-1));
    expect(answer.split(/(?<=[.!?])\s+/).filter(Boolean).length).toBeLessThanOrEqual(2);
    expect(answer).toMatch(/Checkout-api is healthy|Rollback is done/);
  });

  it("caps the reply after an interrupt during generation", async () => {
    class InterruptThenReply implements LlmClient {
      readonly provider = "anthropic" as const;
      hop = 0;
      async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        this.hop += 1;
        if (this.hop === 1) {
          yield { type: "token", token: "Revision 65 is the bad rollout." };
          await new Promise((resolve) => setTimeout(resolve, 40));
          if (request.signal?.aborted) return;
          yield { type: "token", token: " More detail follows." };
          yield { type: "done" };
          return;
        }
        yield {
          type: "token",
          token: "Roll back to revision 64. checkout-api can recover on that image. I can do that when you say so.",
        };
        yield { type: "done" };
      }
    }
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(new InterruptThenReply(), {
      ...hooks(sent),
      onTranscript: (role, text, extra) => {
        if (role === "agent" && text && !extra?.partial) transcripts.push(text);
      },
    });
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    const first = session.handle({ type: "prompt", voicePrompt: "What is going on?", last: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    await session.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "Revision 65 is the bad rollout.",
      durationUntilInterruptMs: 400,
    });
    await first;
    sent.length = 0;
    await session.handle({ type: "prompt", voicePrompt: "What should we do?", last: true });
    const spoken = spokenRelayText(sent).replace(/\s+/g, " ").trim();
    expect(spoken).toBe(transcripts.at(-1));
    expect(spoken.split(/(?<=[.!?])\s+/).filter(Boolean).length).toBeLessThanOrEqual(2);
    expect(spoken).not.toMatch(/(?:^|[.!?]\s+)checkout-api/);
  });

  it("confirms a correct PIN before the rollback finishes", async () => {
    class SlowRollback implements LlmClient {
      readonly provider = "anthropic" as const;
      hop = 0;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        this.hop += 1;
        if (this.hop === 1) {
          yield {
            type: "tool_calls",
            calls: [{ id: "r1", name: "rollback_deployment", arguments: { pin: "4821" } }],
          };
          yield { type: "done" };
          return;
        }
        yield { type: "token", token: "Checkout API is healthy on the previous revision." };
        yield { type: "done" };
      }
    }
    const sent: unknown[] = [];
    const session = new ConversationSession(new SlowRollback(), hooks(sent));
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    const turn = session.handle({
      type: "prompt",
      voicePrompt: "The confirmation PIN is 4821.",
      last: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(spokenRelayText(sent)).toMatch(/PIN confirmed, rolling back now/);
    await turn;
    const spoken = spokenRelayText(sent).replace(/\s+/g, " ").trim();
    expect(spoken).toMatch(/PIN confirmed, rolling back now/);
    expect(spoken).toMatch(/Checkout API is healthy/);
  });

  it("does not say a rollback started when the PIN is wrong", async () => {
    class BadPinRollback implements LlmClient {
      readonly provider = "demo" as const;
      hop = 0;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        this.hop += 1;
        if (this.hop === 1) {
          yield {
            type: "tool_calls",
            calls: [{ id: "r1", name: "rollback_deployment", arguments: { pin: "0000" } }],
          };
          yield { type: "done" };
          return;
        }
        yield { type: "token", token: "The PIN did not match. Please say it again." };
        yield { type: "done" };
      }
    }
    const sent: unknown[] = [];
    const session = new ConversationSession(new BadPinRollback(), hooks(sent));
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await session.handle({
      type: "prompt",
      voicePrompt: "The confirmation PIN is 0000.",
      last: true,
    });
    expect(spokenRelayText(sent)).not.toMatch(/rolling that back now/i);
    expect(spokenRelayText(sent)).toMatch(/PIN did not match/);
  });

  it("does not acknowledge a closing thank-you and does not start a health check", async () => {
    const sent: unknown[] = [];
    const session = new ConversationSession(new (await import("../src/llm/demo")).DemoSreClient(), hooks(sent));
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await session.handle({
      type: "prompt",
      voicePrompt: "Thank you. Alright. Thank you.",
      last: true,
    });
    expect(spokenRelayText(sent)).toMatch(/welcome/i);
    expect(spokenRelayText(sent)).not.toMatch(/check health/i);
    expect(spokenRelayText(sent)).not.toMatch(/postmortem/i);
  });

  it("does not duplicate a completed agent turn when barge-in arrives after speech", async () => {
    const transcripts: Array<{ text: string; interrupted?: boolean }> = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(new ScriptedSpeechClient(["Checkout API is healthy."]), {
      ...hooks(sent),
      onTranscript: (_role, text, extra) => {
        transcripts.push({ text, interrupted: extra?.interrupted });
      },
    });
    await session.handle({
      type: "prompt",
      voicePrompt: "status",
      last: true,
    });
    await session.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "Checkout API is healthy.",
      durationUntilInterruptMs: 120,
    });
    const interrupted = transcripts.filter((turn) => turn.interrupted);
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]?.text).toBe("Checkout API is healthy.");
  });

  it("aborts an in-flight LLM stream on barge-in and records what the caller heard", async () => {
    const llm = new SlowClient();
    const sent: unknown[] = [];
    const bargeIns: string[] = [];
    const session = new ConversationSession(llm, {
      ...hooks(sent),
      onBargeIn: (heard) => {
        bargeIns.push(heard);
      },
    });

    const turn = session.handle({
      type: "prompt",
      voicePrompt: "What is going on?",
      last: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await session.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "Checkout ",
      durationUntilInterruptMs: 180,
    });
    await turn;

    expect(llm.aborted || llm.tokensYielded < 4).toBe(true);
    expect(session.heardText).toBe("Checkout");
    expect(bargeIns).toEqual(["Checkout"]);
    const lastTokens = sent.filter((item) => (item as { last?: boolean }).last === true);
    expect(lastTokens.length).toBe(0);
  });

  it("keeps original whitespace when streamed deltas split mid-word", async () => {
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient(["Ready replicas are 0 o", "f 3."]),
      hooks(sent),
    );
    await session.handle({
      type: "prompt",
      voicePrompt: "What is the replica count?",
      last: true,
    });
    expect(spokenRelayText(sent)).toBe("Ready replicas are 0 of 3.");
    expect(session.spokenText).toBe("Ready replicas are 0 of 3.");
  });

  it("keeps a leading space when a streamed delta begins with whitespace", async () => {
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient(["Ready replicas are 0 of", " 3."]),
      hooks(sent),
    );
    await session.handle({
      type: "prompt",
      voicePrompt: "What is the replica count?",
      last: true,
    });
    expect(spokenRelayText(sent)).toBe("Ready replicas are 0 of 3.");
    expect(session.spokenText).toBe("Ready replicas are 0 of 3.");
    expect(sanitizeSpeechDelta(" 3.")).toBe(" 3.");
    expect(sanitizeSpeechDelta("0 o")).toBe("0 o");
    expect(sanitizeSpeechDelta("f 3.")).toBe("f 3.");
  });

  it("restores a missing space after a spoken sentence boundary", async () => {
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient(["The rollback is the safer fix.", "The older pods are still serving."]),
      hooks(sent),
    );
    await session.handle({
      type: "prompt",
      voicePrompt: "What next?",
      last: true,
    });
    expect(spokenRelayText(sent)).toBe("The rollback is the safer fix. The older pods are still serving.");
  });

  it("speaks CHECKOUT_DB_DSN as separate words instead of a smashed identifier", async () => {
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient(["Pods failed because CHECKOUT_DB_DSN is missing."]),
      hooks(sent),
    );
    await session.handle({
      type: "prompt",
      voicePrompt: "Why is checkout-api crashing?",
      last: true,
    });
    expect(spokenRelayText(sent)).toBe("Pods failed because checkout DB DSN is missing.");
    expect(spokenRelayText(sent)).not.toContain("CHECKOUTDBDSN");
    expect(sanitizeForSpeech("CHECKOUT_DB_DSN")).toBe("checkout DB DSN");
  });

  it("clears the streaming transcript when an agent turn completes", async () => {
    const transcripts: Array<{ text: string; partial?: boolean; clearPartial?: boolean }> = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(new ScriptedSpeechClient(["Checkout ", "API ", "is healthy."]), {
      ...hooks(sent),
      onTranscript: (_role, text, extra) => {
        transcripts.push({ text, partial: extra?.partial, clearPartial: extra?.clearPartial });
      },
    });
    await session.handle({
      type: "prompt",
      voicePrompt: "What is the status?",
      last: true,
    });
    expect(transcripts.some((turn) => turn.partial && turn.text.includes("Checkout"))).toBe(true);
    expect(transcripts.at(-1)).toMatchObject({ text: "Checkout API is healthy." });
    expect(transcripts.at(-1)?.partial).toBeFalsy();
    expect(transcripts.filter((turn) => turn.partial).length).toBeGreaterThan(0);
  });

  it("does not speak a partial PIN sentence after the PIN was already requested", async () => {
    class RepeatPin implements LlmClient {
      readonly provider = "anthropic" as const;
      hop = 0;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        this.hop += 1;
        if (this.hop === 1) {
          yield { type: "token", token: "Please read back the 4-digit confirmation PIN." };
        } else {
          yield { type: "token", token: "Checkout API is still failing. " };
          yield { type: "token", token: "I'm still waiting on the " };
          yield { type: "token", token: "PIN." };
        }
        yield { type: "done" };
      }
    }
    const sent: unknown[] = [];
    const transcripts: string[] = [];
    const session = new ConversationSession(new RepeatPin(), {
      ...hooks(sent),
      onTranscript: (role, text, extra) => {
        if (role === "agent" && text && !extra?.partial) transcripts.push(text);
      },
    });
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await session.handle({ type: "prompt", voicePrompt: "What is going on?", last: true });
    sent.length = 0;
    await session.handle({ type: "prompt", voicePrompt: "Yeah, that makes sense.", last: true });
    expect(spokenRelayText(sent).trim()).toBe("Checkout API is still failing.");
    expect(spokenRelayText(sent)).not.toMatch(/waiting on the/i);
    expect(transcripts.at(-1)).toBe("Checkout API is still failing.");
  });

  it("asks for the PIN when the caller says roll it back", async () => {
    class AskPin implements LlmClient {
      readonly provider = "anthropic" as const;
      hop = 0;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        this.hop += 1;
        if (this.hop === 1) {
          yield { type: "token", token: "Please read back the 4-digit confirmation PIN." };
        } else {
          yield { type: "token", token: "Please read back the 4-digit confirmation PIN." };
        }
        yield { type: "done" };
      }
    }
    const sent: unknown[] = [];
    const session = new ConversationSession(new AskPin(), hooks(sent));
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await session.handle({ type: "prompt", voicePrompt: "What should we do?", last: true });
    sent.length = 0;
    await session.handle({ type: "prompt", voicePrompt: "Roll it back.", last: true });
    expect(spokenRelayText(sent)).toMatch(/PIN/);
  });

  it("marks a playback interrupt on the existing reply and restores spacing", async () => {
    const transcripts: Array<{ text: string; interrupted?: boolean; partial?: boolean }> = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient(["The logs are in. One new pod is crash looping."]),
      {
        ...hooks(sent),
        onTranscript: (role, text, extra) => {
          if (role === "agent") transcripts.push({ text, interrupted: extra?.interrupted, partial: extra?.partial });
        },
      },
    );
    await session.handle({ type: "prompt", voicePrompt: "What is going on?", last: true });
    await session.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "One new pod is crash looping.",
      durationUntilInterruptMs: 900,
    });
    const finals = transcripts.filter((turn) => turn.text && !turn.partial);
    expect(finals.at(-1)).toMatchObject({
      text: "The logs are in. One new pod is crash looping.",
      interrupted: true,
    });
  });

  it("replaces the completed assistant history on a playback interrupt", async () => {
    const seen: string[][] = [];
    class CaptureClient implements LlmClient {
      readonly provider = "demo" as const;
      async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        seen.push(request.messages.filter((message) => message.role === "assistant").map((message) => message.content));
        yield { type: "token", token: "The logs show one failing pod." };
        yield { type: "done" };
      }
    }
    const sent: unknown[] = [];
    const session = new ConversationSession(new CaptureClient(), hooks(sent));
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await session.handle({ type: "prompt", voicePrompt: "What is going on?", last: true });
    await session.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "The logs show one failing pod.",
      durationUntilInterruptMs: 400,
    });
    await session.handle({ type: "prompt", voicePrompt: "Check the error logs.", last: true });
    const lastAssistants = seen.at(-1) ?? [];
    expect(lastAssistants.filter((text) => /failing pod/.test(text))).toHaveLength(1);
  });

  it("does not start a reply until setup finishes", async () => {
    let releaseSetup: (() => void) | undefined;
    const setupGate = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });
    const order: string[] = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(new ScriptedSpeechClient(["Checkout API is healthy."]), {
      ...hooks(sent),
      onSetup: async () => {
        order.push("setup-start");
        await setupGate;
        order.push("setup-done");
      },
      onTranscript: (role, text) => {
        if (role === "caller") order.push(`caller:${text}`);
      },
    });
    const setup = session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    const prompt = session.handle({
      type: "prompt",
      voicePrompt: "What's the status of checkout-api?",
      last: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(["setup-start"]);
    releaseSetup?.();
    await setup;
    await prompt;
    expect(order).toEqual(["setup-start", "setup-done", "caller:What's the status of checkout-api?"]);
    expect(spokenRelayText(sent)).toMatch(/Checkout API is healthy/);
  });

  it("does not ask for the PIN in the first diagnosis", async () => {
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient([
        "Revision 37 is failing because checkout DB DSN is missing. I recommend rolling back. Please read back the 4-digit confirmation PIN.",
      ]),
      hooks(sent),
    );
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await session.handle({ type: "prompt", voicePrompt: "What is going on with checkout-api?", last: true });
    expect(spokenRelayText(sent)).toMatch(/recommend rolling back/);
    expect(spokenRelayText(sent)).not.toMatch(/PIN/);
  });

  it("stores exactly what was spoken and does not let a holding line drop the cause", async () => {
    class SlowDiagnosis implements LlmClient {
      readonly provider = "anthropic" as const;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        await new Promise((resolve) => setTimeout(resolve, 1900));
        yield {
          type: "token",
          token:
            "Give me a second. Revision 55 is the bad rollout. It's missing the checkout DB DSN variable.",
        };
        yield { type: "done" };
      }
    }
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(new SlowDiagnosis(), {
      ...hooks(sent),
      onTranscript: (role, text, extra) => {
        if (role === "agent" && text && !extra?.partial) transcripts.push(text);
      },
    });
    await session.handle({ type: "prompt", voicePrompt: "What is going on?", last: true });
    const spoken = spokenRelayText(sent).replace(/\s+/g, " ").trim();
    expect(transcripts.at(-1)).toBe(spoken);
    expect(spoken).toContain("checkout DB DSN");
    expect(spoken.startsWith("Give me a second.")).toBe(true);
    expect(spoken.match(/Give me a second/g)?.length).toBe(1);
  });

  it("starts a fast reply with the answer and keeps spoken and stored text identical", async () => {
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient([
        "Give me a second. Revision 55 is the bad rollout. It's missing the checkout DB DSN variable and is running busybox instead of nginx.",
      ]),
      {
        ...hooks(sent),
        onTranscript: (role, text, extra) => {
          if (role === "agent" && text && !extra?.partial) transcripts.push(text);
        },
      },
    );
    await session.handle({ type: "prompt", voicePrompt: "What is going on?", last: true });
    const spoken = spokenRelayText(sent).replace(/\s+/g, " ").trim();
    expect(spoken.startsWith("Revision 55 is the bad rollout.")).toBe(true);
    expect(spoken).not.toMatch(/Give me a second/);
    expect(transcripts.at(-1)).toBe(spoken);
  });

  it("streams a capped reply without a model holding opener", async () => {
    class LongReply implements LlmClient {
      readonly provider = "anthropic" as const;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        const reply =
          "Give me a second. Checkout-api revision 65 is the bad rollout. It's running a busybox image instead of the nginx image from revision 64, and it's missing the checkout DB DSN variable, so the new pod crashes on startup. I recommend rolling back to revision 64.";
        for (const token of reply.split(/(\s+)/)) yield { type: "token", token };
        yield { type: "done" };
      }
    }
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(new LongReply(), {
      ...hooks(sent),
      onTranscript: (role, text, extra) => {
        if (role === "agent" && text && !extra?.partial) transcripts.push(text);
      },
    });
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await session.handle({ type: "prompt", voicePrompt: "What is going on with checkout-api?", last: true });
    const spoken = spokenRelayText(sent).replace(/\s+/g, " ").trim();
    const sentences = spoken.split(/(?<=[.!?])\s+/).filter(Boolean);
    const words = spoken.split(/\s+/).filter(Boolean);
    expect(spoken).toBe(transcripts.at(-1));
    expect(spoken).not.toMatch(/Give me a second/i);
    expect(sentences.length).toBeLessThanOrEqual(2);
    expect(words.length).toBeLessThanOrEqual(35);
    expect(spoken).toMatch(/revision 65 is the bad rollout/i);
  });

  it("does not append tokens from an aborted generation after an interrupt", async () => {
    class LateTokenClient implements LlmClient {
      readonly provider = "anthropic" as const;
      async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        yield { type: "token", token: "The panic happens when it tries to open the database connection pool." };
        await new Promise((resolve) => setTimeout(resolve, 40));
        yield { type: "token", token: "27 alpine image." };
        if (request.signal?.aborted) return;
        yield { type: "done" };
      }
    }
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(new LateTokenClient(), {
      ...hooks(sent),
      onTranscript: (role, text, extra) => {
        if (role === "agent" && text && !extra?.partial) transcripts.push(text);
      },
    });
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    const turn = session.handle({
      type: "prompt",
      voicePrompt: "Tell me everything you know about this incident.",
      last: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    await session.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "The panic happens when it tries to open the database connection pool.",
      durationUntilInterruptMs: 800,
    });
    await turn;
    const spoken = `${spokenRelayText(sent)} ${transcripts.join(" ")}`;
    expect(spoken).not.toContain("pool.27");
    expect(spoken).not.toContain("27 alpine");
  });

  it("keeps a normal reply to two complete sentences", async () => {
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient([
        "Revision 37 is failing. The new pod is missing checkout DB DSN. Three older pods are still serving. I recommend rolling back.",
      ]),
      {
        ...hooks(sent),
        onTranscript: (role, text, extra) => {
          if (role === "agent" && text && !extra?.partial) transcripts.push(text);
        },
      },
    );
    await session.handle({ type: "prompt", voicePrompt: "What is going on?", last: true });
    expect(spokenRelayText(sent).trim()).toBe(
      "Revision 37 is failing. The new pod is missing checkout DB DSN.",
    );
    expect(transcripts.at(-1)).toBe("Revision 37 is failing. The new pod is missing checkout DB DSN.");
  });

  it("logs relay diagnostics without transcript text or phone numbers", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };
    try {
      const sent: unknown[] = [];
      const session = new ConversationSession(new ScriptedSpeechClient(["Checkout API is healthy."]), hooks(sent));
      await session.handleRaw(
        JSON.stringify({ type: "setup", callSid: "CA123", from: "+15555550100", to: "+15555550199" }),
      );
      await session.handleRaw(JSON.stringify({ type: "prompt", voicePrompt: "What is the status?", last: true }));
      await session.handleRaw(
        JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Hold on", durationUntilInterruptMs: 420 }),
      );
    } finally {
      console.log = original;
    }
    const joined = lines.join("\n");
    expect(joined).toContain('"type":"setup"');
    expect(joined).toContain('"type":"prompt"');
    expect(joined).toContain('"durationUntilInterruptMs":420');
    expect(joined).not.toContain("+15555550100");
    expect(joined).not.toContain("What is the status?");
    expect(joined).not.toContain("Hold on");
  });

  it("asks for the PIN on the first request, then strips later unsolicited PIN requests without dropping other speech", async () => {
    class PinThenStatus implements LlmClient {
      readonly provider = "anthropic" as const;
      hop = 0;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        this.hop += 1;
        if (this.hop === 1) {
          yield { type: "token", token: "Please read back the 4-digit confirmation PIN." };
        } else {
          yield { type: "token", token: "Checkout " };
          yield { type: "token", token: "API is healthy. " };
          yield { type: "token", token: "Please read back the confirmation PIN." };
        }
        yield { type: "done" };
      }
    }
    const sent: unknown[] = [];
    const session = new ConversationSession(new PinThenStatus(), hooks(sent));
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await session.handle({
      type: "prompt",
      voicePrompt: "Please roll back checkout-api.",
      last: true,
    });
    expect(spokenRelayText(sent)).toMatch(/confirmation PIN/);
    sent.length = 0;
    await session.handle({
      type: "prompt",
      voicePrompt: "Is checkout-api healthy now?",
      last: true,
    });
    expect(spokenRelayText(sent)).toMatch(/Checkout API is healthy/);
    expect(spokenRelayText(sent)).not.toMatch(/PIN/);
  });

  it("restores conversation history after the session is recreated", async () => {
    const seen: string[] = [];
    class CaptureClient implements LlmClient {
      readonly provider = "demo" as const;
      async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        seen.push(request.messages.map((message) => `${message.role}:${message.content}`).join("|"));
        yield { type: "token", token: "The error logs are ready. The new pod is missing checkout DB DSN." };
        yield { type: "done" };
      }
    }
    const sent: unknown[] = [];
    const transcripts: Array<{ text: string; interrupted?: boolean; replaceLast?: boolean }> = [];
    const first = new ConversationSession(new CaptureClient(), {
      ...hooks(sent),
      onTranscript: (role, text, extra) => {
        if (role === "agent" && text && !extra?.partial) {
          transcripts.push({ text, interrupted: extra?.interrupted, replaceLast: extra?.replaceLast });
        }
      },
    });
    await first.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    await first.handle({ type: "prompt", voicePrompt: "Can you check the logs?", last: true });
    const saved = first.snapshot();

    const restored = new ConversationSession(new CaptureClient(), {
      ...hooks(sent),
      onTranscript: (role, text, extra) => {
        if (role === "agent" && text && !extra?.partial) {
          transcripts.push({ text, interrupted: extra?.interrupted, replaceLast: extra?.replaceLast });
        }
      },
    });
    restored.restore(saved);
    await restored.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "The new pod is missing checkout DB DSN.",
      durationUntilInterruptMs: 12000,
    });
    expect(transcripts.at(-1)).toMatchObject({
      text: "The error logs are ready. The new pod is missing checkout DB DSN.",
      interrupted: true,
      replaceLast: true,
    });
    await restored.handle({ type: "prompt", voicePrompt: "What should we do?", last: true });
    expect(seen.at(-1)).toMatch(/user:Can you check the logs/);
    expect(seen.at(-1)).toMatch(/assistant:The error logs are ready/);
  });

  it("lets a new prompt replace an in-flight turn", async () => {
    const llm = new SlowClient();
    const sent: unknown[] = [];
    const session = new ConversationSession(llm, hooks(sent));
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    const first = session.handle({
      type: "prompt",
      voicePrompt: "Tell me everything.",
      last: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = session.handle({
      type: "prompt",
      voicePrompt: "What should we do?",
      last: true,
    });
    await Promise.all([first, second]);
    expect(llm.aborted || llm.tokensYielded < 4).toBe(true);
    expect(spokenRelayText(sent)).toMatch(/failing/);
  });

  it("speaks an identifier split across stream tokens as separate words", async () => {
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient(["The only error is missing CHECKOUT_DB", "_DSN on boot."]),
      hooks(sent),
    );
    await session.handle({ type: "prompt", voicePrompt: "Check the logs.", last: true });
    expect(spokenRelayText(sent)).toContain("checkout DB DSN");
    expect(spokenRelayText(sent)).not.toContain("DBDSN");
  });

  it("keeps a natural opener in both speech and the stored reply", async () => {
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient(["Okay, rolling that back now. Checkout API is healthy."]),
      {
        ...hooks(sent),
        onTranscript: (role, text, extra) => {
          if (role === "agent" && text && !extra?.partial) transcripts.push(text);
        },
      },
    );
    await session.handle({ type: "prompt", voicePrompt: "Roll it back.", last: true });
    expect(spokenRelayText(sent)).toBe("Okay, rolling that back now. Checkout API is healthy.");
    expect(transcripts.at(-1)).toBe("Okay, rolling that back now. Checkout API is healthy.");
  });

  it("ends an interrupted reply on a complete sentence", async () => {
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    class CutoffClient implements LlmClient {
      readonly provider = "anthropic" as const;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        yield {
          type: "token",
          token: "Revision 36 used nginx. The recorded change cause is missing the chec",
        };
        yield { type: "done", stopReason: "max_tokens" };
      }
    }
    const session = new ConversationSession(
      new CutoffClient(),
      {
        ...hooks(sent),
        onTranscript: (role, text, extra) => {
          if (role === "agent" && extra?.interrupted) transcripts.push(text);
        },
      },
    );
    await session.handle({ type: "prompt", voicePrompt: "Tell me everything.", last: true });
    await session.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "Revision 36 used nginx. The recorded change cause is missing the chec",
      durationUntilInterruptMs: 500,
    });
    expect(transcripts.at(-1)).toBe("Revision 36 used nginx.");
  });

  it("ends a max_tokens reply on a complete sentence", async () => {
    class TruncatedClient implements LlmClient {
      readonly provider = "anthropic" as const;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        yield { type: "token", token: "Revision 36 used nginx. The recorded change cause is missing the chec" };
        yield { type: "done", stopReason: "max_tokens" };
      }
    }
    const transcripts: string[] = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(new TruncatedClient(), {
      ...hooks(sent),
      onTranscript: (role, text, extra) => {
        if (role === "agent" && text && !extra?.partial) transcripts.push(text);
      },
    });
    await session.handle({ type: "prompt", voicePrompt: "Tell me everything.", last: true });
    expect(spokenRelayText(sent).trim()).toBe("Revision 36 used nginx.");
    expect(transcripts.at(-1)).toBe("Revision 36 used nginx.");
    expect(spokenRelayText(sent)).not.toContain("chec");
  });

  it("restores an interrupted opening when spacing differs", async () => {
    const transcripts: Array<{ text: string; interrupted?: boolean }> = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(
      new ScriptedSpeechClient([
        "The deploy record is ready. The recorded change cause is v2.0.0-rc1.",
      ]),
      {
        ...hooks(sent),
        onTranscript: (role, text, extra) => {
          if (role === "agent" && text && !extra?.partial) {
            transcripts.push({ text, interrupted: extra?.interrupted });
          }
        },
      },
    );
    await session.handle({ type: "prompt", voicePrompt: "Check the logs.", last: true });
    await session.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "The recorded change cause is v2. 0.0-rc1.",
      durationUntilInterruptMs: 800,
    });
    expect(transcripts.at(-1)).toMatchObject({
      text: "The deploy record is ready. The recorded change cause is v2.0.0-rc1.",
      interrupted: true,
    });
  });

  it("keeps stored call history bounded", async () => {
    const sent: unknown[] = [];
    const session = new ConversationSession(new ScriptedSpeechClient(["Checkout API is healthy."]), hooks(sent));
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    session.restore({
      ...session.snapshot(),
      messages: [
        { role: "system", content: "You are an SRE." },
        ...Array.from({ length: 100 }, (_, index) => ({
          role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
          content: `turn ${index} ${"detail ".repeat(300)}`,
        })),
      ],
    });
    const saved = session.snapshot();
    expect(saved.messages.length).toBeLessThanOrEqual(81);
    expect(saved.messages[0]?.role).toBe("system");
    expect(saved.messages[1]?.role).toBe("user");
    expect(saved.messages.every((message) => message.content.length <= 1201)).toBe(true);
  });

  it("does not trim call history onto an orphaned tool result", async () => {
    const sent: unknown[] = [];
    const session = new ConversationSession(new ScriptedSpeechClient(["Checkout API is healthy."]), hooks(sent));
    await session.handle({ type: "setup", callSid: "SIM", from: "+15555550100" });
    const filler = Array.from({ length: 78 }, (_, index) => ({
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `later ${index}`,
    }));
    session.restore({
      ...session.snapshot(),
      messages: [
        { role: "system", content: "You are an SRE." },
        { role: "user", content: "What is going on?" },
        { role: "assistant", content: "Revision 37 is failing." },
        { role: "user", content: "Roll it back." },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tool-1", name: "rollback_deployment", arguments: { pin: "4821" } }],
        },
        { role: "tool", name: "rollback_deployment", toolCallId: "tool-1", content: "Rollback succeeded." },
        { role: "assistant", content: "The rollback is done." },
        ...filler,
      ],
    });
    const saved = session.snapshot().messages;
    expect(saved[1]?.role).toBe("user");
    const toolIndex = saved.findIndex((message) => message.role === "tool");
    expect(toolIndex).toBeGreaterThan(1);
    expect(saved[toolIndex - 1]?.role).toBe("assistant");
    expect(saved[toolIndex - 1]?.toolCalls?.[0]?.id).toBe("tool-1");
  });

  it("stores spoken text and hides raw API errors when a turn fails", async () => {
    class FailingClient implements LlmClient {
      readonly provider = "anthropic" as const;
      async *stream(_request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
        yield { type: "token", token: "The rollback is done. " };
        throw new Error('Anthropic request failed (400): {"type":"error","error":{"message":"unexpected tool_result"}}');
      }
    }
    const transcripts: Array<{ role: string; text: string }> = [];
    const sent: unknown[] = [];
    const session = new ConversationSession(new FailingClient(), {
      ...hooks(sent),
      onTranscript: (role, text) => {
        if (text) transcripts.push({ role, text });
      },
    });
    await session.handle({ type: "prompt", voicePrompt: "The confirmation PIN is 4821.", last: true });
    expect(transcripts.some((turn) => turn.role === "agent" && turn.text.includes("The rollback is done."))).toBe(true);
    expect(transcripts.some((turn) => /Anthropic request failed|tool_result|400/.test(turn.text))).toBe(false);
    expect(transcripts.some((turn) => turn.text === "The commander hit a temporary fault.")).toBe(true);
  });

  it("keeps interrupted agent text in the transcript", async () => {
    const llm = new SlowClient();
    const sent: unknown[] = [];
    const transcripts: Array<{ text: string; interrupted?: boolean }> = [];
    const session = new ConversationSession(llm, {
      ...hooks(sent),
      onTranscript: (_role, text, extra) => {
        transcripts.push({ text, interrupted: extra?.interrupted });
      },
    });
    const turn = session.handle({
      type: "prompt",
      voicePrompt: "What is going on?",
      last: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await session.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "Checkout ",
      durationUntilInterruptMs: 180,
    });
    await turn;
    expect(transcripts.some((turnItem) => turnItem.interrupted && turnItem.text.startsWith("Checkout"))).toBe(true);
    expect(transcripts.filter((turnItem) => turnItem.interrupted && turnItem.text.startsWith("Checkout"))).toHaveLength(1);
  });

  it("clears the streaming placeholder when a turn is interrupted", async () => {
    const llm = new SlowClient();
    const sent: unknown[] = [];
    const transcripts: Array<{ text: string; partial?: boolean; clearPartial?: boolean; interrupted?: boolean }> = [];
    const session = new ConversationSession(llm, {
      ...hooks(sent),
      onTranscript: (_role, text, extra) => {
        transcripts.push({
          text,
          partial: extra?.partial,
          clearPartial: extra?.clearPartial,
          interrupted: extra?.interrupted,
        });
      },
    });

    const turn = session.handle({
      type: "prompt",
      voicePrompt: "What is going on?",
      last: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await session.handle({
      type: "interrupt",
      utteranceUntilInterrupt: "Checkout ",
      durationUntilInterruptMs: 180,
    });
    await turn;

    expect(transcripts.some((item) => item.interrupted || item.clearPartial)).toBe(true);
    expect(transcripts.at(-1)?.partial).toBeFalsy();
  });
});
