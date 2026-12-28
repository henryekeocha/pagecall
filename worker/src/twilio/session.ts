import type { LlmClient } from "../llm/types";
import { redactInternalConfig, sanitizeForSpeech, sanitizeSpeechDelta } from "../llm/prompt";
import type { ChatMessage, LlmToolCall } from "../types";
import { auditArgs, executeTool, type ToolResult, type ToolRuntime } from "../tools/execute";
import { parseRelayMessage, textToken, type RelayInbound } from "./protocol";

export interface SessionHooks {
  sendRelay: (payload: unknown) => void;
  onTranscript: (
    role: "caller" | "agent" | "system",
    text: string,
    extra?: { interrupted?: boolean; partial?: boolean; clearPartial?: boolean },
  ) => Promise<void> | void;
  onBargeIn: (heard: string) => Promise<void> | void;
  onTool: (event: {
    name: string;
    args: Record<string, unknown>;
    latencyMs: number;
    ok: boolean;
    summary: string;
  }) => Promise<void> | void;
  onSetup: (message: Extract<RelayInbound, { type: "setup" }>) => Promise<void> | void;
  onDtmf?: (digits: string) => Promise<void> | void;
  toolRuntime: () => ToolRuntime;
  systemPrompt: () => string;
}

export class ConversationSession {
  private abort: AbortController | null = null;
  private spoken = "";
  private heard = "";
  private dtmfBuffer = "";
  private messages: ChatMessage[] = [];
  private turnActive = false;

  constructor(
    private readonly llm: LlmClient,
    private readonly hooks: SessionHooks,
  ) {}

  get heardText(): string {
    return this.heard;
  }

  get spokenText(): string {
    return this.spoken;
  }

  get isTurnActive(): boolean {
    return this.turnActive;
  }

  abortInFlight(reason = "interrupt"): void {
    if (this.abort) {
      this.abort.abort(reason);
      this.abort = null;
    }
    this.turnActive = false;
  }

  async handleRaw(raw: string): Promise<void> {
    const message = parseRelayMessage(raw);
    if (!message) {
      await this.hooks.onTranscript("system", "Ignored an unrecognized ConversationRelay message.");
      return;
    }
    await this.handle(message);
  }

  async handle(message: RelayInbound): Promise<void> {
    switch (message.type) {
      case "setup":
        await this.hooks.onSetup(message);
        this.messages = [{ role: "system", content: this.hooks.systemPrompt() }];
        return;
      case "prompt":
        await this.handlePrompt(message.voicePrompt, message.last);
        return;
      case "interrupt":
        await this.handleInterrupt(message.utteranceUntilInterrupt ?? this.spoken);
        return;
      case "dtmf":
        await this.handleDtmf(message.digit);
        return;
      case "error":
        await this.hooks.onTranscript(
          "system",
          message.description || "ConversationRelay reported an error.",
        );
        return;
      case "info":
        return;
    }
  }

  private async handlePrompt(voicePrompt: string, last: boolean): Promise<void> {
    const text = voicePrompt.trim();
    if (!text) return;
    if (!last) {
      await this.hooks.onTranscript("caller", text, { partial: true });
      return;
    }
    this.abortInFlight("new-prompt");
    await this.hooks.onTranscript("caller", text);
    this.messages.push({ role: "user", content: text });
    await this.runTurn();
  }

  private async handleInterrupt(utterance: string): Promise<void> {
    this.abortInFlight("barge-in");
    this.heard = utterance;
    if (this.spoken) {
      this.messages.push({
        role: "assistant",
        content: utterance || this.spoken,
      });
    }
    await this.hooks.onBargeIn(utterance);
    await this.hooks.onTranscript("agent", utterance || this.spoken, { interrupted: true });
  }

  private async handleDtmf(digit: string): Promise<void> {
    if (!digit) return;
    this.dtmfBuffer += digit;
    await this.hooks.onDtmf?.(this.dtmfBuffer);
    if (this.dtmfBuffer.length >= 4) {
      const pin = this.dtmfBuffer.slice(-4);
      this.dtmfBuffer = "";
      await this.handlePrompt(`The confirmation PIN is ${pin}`, true);
    }
  }

  private async runTurn(): Promise<void> {
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.turnActive = true;
    this.spoken = "";
    let assistantText = "";
    let pendingTools: LlmToolCall[] = [];
    let settled = false;

    try {
      for (let hop = 0; hop < 6; hop += 1) {
        if (signal.aborted) return;
        assistantText = "";
        pendingTools = [];
        this.messages[0] = { role: "system", content: this.hooks.systemPrompt() };

        for await (const event of this.llm.stream({ messages: this.messages, signal })) {
          if (signal.aborted) return;
          if (event.type === "token") {
            assistantText += event.token;
            const spoken = sanitizeSpeechDelta(event.token);
            if (!spoken) continue;
            this.spoken += spoken;
            this.hooks.sendRelay(textToken(spoken, false));
            await this.hooks.onTranscript("agent", this.spoken, { partial: true });
          } else if (event.type === "tool_calls") {
            pendingTools = event.calls;
          }
        }

        if (signal.aborted) return;

        if (pendingTools.length > 0) {
          this.messages.push({
            role: "assistant",
            content: assistantText,
            toolCalls: pendingTools,
          });
          for (const call of pendingTools) {
            if (signal.aborted) return;
            const started = Date.now();
            const result: ToolResult = await executeTool(
              call.name,
              call.arguments ?? {},
              this.hooks.toolRuntime(),
            );
            const summary = redactInternalConfig(result.summary);
            await this.hooks.onTool({
              name: call.name,
              args: auditArgs(call.arguments ?? {}),
              latencyMs: Date.now() - started,
              ok: result.ok,
              summary,
            });
            this.messages.push({
              role: "tool",
              name: call.name,
              toolCallId: call.id,
              content: summary,
            });
          }
          continue;
        }

        const finalText = sanitizeForSpeech(assistantText) || assistantText || "I am still here.";
        this.hooks.sendRelay(textToken("", true));
        this.heard = finalText;
        this.messages.push({ role: "assistant", content: finalText });
        await this.hooks.onTranscript("agent", finalText);
        settled = true;
        return;
      }
      const fallback = "I need a moment. Please repeat the last request.";
      this.hooks.sendRelay(textToken(fallback, true));
      await this.hooks.onTranscript("agent", fallback);
      settled = true;
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : "The commander hit an internal error.";
      this.hooks.sendRelay(textToken("I hit a temporary fault. Please repeat that.", true));
      await this.hooks.onTranscript("system", message);
      settled = true;
    } finally {
      if (!settled) {
        await this.hooks.onTranscript("agent", "", { clearPartial: true });
      }
      if (this.abort?.signal === signal) this.abort = null;
      this.turnActive = false;
    }
  }
}
