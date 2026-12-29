import type { LlmClient } from "../llm/types";
import { joinSpeech, redactInternalConfig, sanitizeForSpeech, sanitizeSpeechDelta } from "../llm/prompt";
import type { ChatMessage, LlmToolCall } from "../types";
import { auditArgs, executeTool, type ToolResult, type ToolRuntime } from "../tools/execute";
import { acknowledgementFor } from "./ack";
import { extractPin, verifyPin } from "../tools/pin";
import { isMutatingTool } from "../tools/definitions";
import {
  isPinRequest,
  pinRepeatAllowed,
  sentenceMayAskForPin,
  splitSpokenSentences,
  stripPinRequests,
} from "./pin-speech";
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
  pinAlreadyRequested?: () => boolean;
  markPinRequested?: () => void;
}

export class ConversationSession {
  private abort: AbortController | null = null;
  private spoken = "";
  private heard = "";
  private dtmfBuffer = "";
  private messages: ChatMessage[] = [];
  private turnActive = false;
  private committedSpeech = "";
  private lastAck = "";
  private lastCallerText = "";
  private lastAgentText = "";
  private turnCount = 0;
  private pinRequested = false;
  private stripPinThisTurn = false;
  private pinSentence = "";
  private interruptedHeard = "";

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

  get lastCallerUtterance(): string {
    return this.lastCallerText;
  }

  abortInFlight(reason = "interrupt"): void {
    if (this.abort) {
      this.abort.abort(reason);
      this.abort = null;
    }
    this.turnActive = false;
  }

  clearSpoken(): void {
    this.spoken = "";
    this.committedSpeech = "";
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
        this.pinRequested = Boolean(this.hooks.pinAlreadyRequested?.());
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
    this.lastCallerText = text;
    await this.hooks.onTranscript("caller", text);
    this.messages.push({ role: "user", content: text });
    await this.runTurn();
  }

  private async handleInterrupt(utterance: string): Promise<void> {
    const heard = utterance || this.spoken;
    const alreadyCommitted =
      !this.turnActive &&
      Boolean(this.committedSpeech) &&
      (this.committedSpeech === heard ||
        this.committedSpeech.startsWith(heard) ||
        heard.startsWith(this.committedSpeech));
    this.abortInFlight("barge-in");
    this.heard = heard;
    if (alreadyCommitted) {
      await this.hooks.onBargeIn(heard);
      await this.hooks.onTranscript("agent", "", { clearPartial: true });
      return;
    }
    const interruptedText = heard || this.spoken;
    if (interruptedText.trim() && interruptedText === this.interruptedHeard) {
      await this.hooks.onBargeIn(interruptedText);
      await this.hooks.onTranscript("agent", "", { clearPartial: true });
      return;
    }
    if (interruptedText.trim()) {
      this.interruptedHeard = interruptedText;
      this.messages.push({
        role: "assistant",
        content: interruptedText,
      });
    }
    await this.hooks.onBargeIn(interruptedText || heard);
    if (interruptedText.trim()) {
      await this.hooks.onTranscript("agent", interruptedText, { interrupted: true });
    } else {
      await this.hooks.onTranscript("agent", "", { clearPartial: true });
    }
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

  private pinWasRequested(): boolean {
    return this.pinRequested || Boolean(this.hooks.pinAlreadyRequested?.());
  }

  private notePinRequested(): void {
    this.pinRequested = true;
    this.hooks.markPinRequested?.();
  }

  private shouldStripPinRequests(): boolean {
    if (!this.pinWasRequested()) return false;
    return !pinRepeatAllowed({
      callerText: this.lastCallerText,
      expectedPin: this.hooks.toolRuntime().pin,
    });
  }

  private emitSpeech(delta: string): void {
    if (!delta) return;
    const joined = joinSpeech(this.spoken, delta);
    const outbound = joined.slice(this.spoken.length);
    this.spoken = joined;
    if (outbound) this.hooks.sendRelay(textToken(outbound, false));
    if (isPinRequest(this.spoken)) this.notePinRequested();
  }

  private flushPinBuffer(force: boolean): void {
    if (!this.pinSentence) return;
    const { complete, rest } = splitSpokenSentences(this.pinSentence);
    const pending = force ? [...complete, rest] : complete;
    this.pinSentence = force ? "" : rest;
    for (const sentence of pending) {
      if (!sentence) continue;
      if (this.stripPinThisTurn && isPinRequest(sentence)) continue;
      this.emitSpeech(sentence);
    }
  }

  private speakDelta(delta: string): void {
    const spoken = sanitizeSpeechDelta(delta);
    if (!spoken) return;
    if (!this.stripPinThisTurn) {
      this.emitSpeech(spoken);
      return;
    }
    const next = joinSpeech(this.pinSentence, spoken);
    if (!this.pinSentence && !sentenceMayAskForPin(next) && !/[.!?]\s*$/.test(next)) {
      this.emitSpeech(spoken);
      return;
    }
    this.pinSentence = next;
    if (!sentenceMayAskForPin(this.pinSentence) && /[.!?]\s*$/.test(this.pinSentence)) {
      const ready = this.pinSentence;
      this.pinSentence = "";
      this.emitSpeech(ready);
      return;
    }
    this.flushPinBuffer(false);
  }

  private async speakAck(text: string): Promise<void> {
    if (!text || text === this.lastAck) return;
    this.lastAck = text;
    const token = this.spoken ? ` ${text} ` : `${text} `;
    this.spoken = joinSpeech(this.spoken, token);
    this.hooks.sendRelay(textToken(token, false));
    await this.hooks.onTranscript("agent", this.spoken, { partial: true });
  }

  private async runTurn(): Promise<void> {
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.turnActive = true;
    this.spoken = "";
    this.pinSentence = "";
    this.interruptedHeard = "";
    this.stripPinThisTurn = this.shouldStripPinRequests();
    this.lastAck = "";
    let assistantText = "";
    let pendingTools: LlmToolCall[] = [];
    let settled = false;
    let acknowledged = false;

    try {
      for (let hop = 0; hop < 6; hop += 1) {
        if (signal.aborted) return;
        assistantText = "";
        pendingTools = [];
        if (this.messages[0]?.role === "system") {
          this.messages[0] = { role: "system", content: this.hooks.systemPrompt() };
        } else {
          this.messages.unshift({ role: "system", content: this.hooks.systemPrompt() });
        }

        for await (const event of this.llm.stream({ messages: this.messages, signal })) {
          if (signal.aborted) return;
          if (event.type === "token") {
            assistantText = joinSpeech(assistantText, event.token);
            this.speakDelta(event.token);
            if (this.spoken) {
              await this.hooks.onTranscript("agent", this.spoken, { partial: true });
            }
          } else if (event.type === "tool_calls") {
            pendingTools = event.calls;
          }
        }

        if (signal.aborted) return;

        if (pendingTools.length > 0) {
          if (!assistantText.trim() && !acknowledged) {
            const runtime = this.hooks.toolRuntime();
            const mutating = pendingTools.find((tool) => isMutatingTool(tool.name));
            const pinValue =
              typeof mutating?.arguments?.pin === "string"
                ? mutating.arguments.pin
                : extractPin(this.lastCallerText) ?? "";
            const pinOk = !mutating || verifyPin(pinValue, runtime.pin).ok;
            const ack = pinOk
              ? acknowledgementFor(this.lastCallerText, pendingTools, this.turnCount)
              : null;
            if (ack) await this.speakAck(ack);
            acknowledged = true;
          }
          this.messages.push({
            role: "assistant",
            content: assistantText,
            toolCalls: pendingTools,
          });
          for (const call of pendingTools) {
            if (signal.aborted) return;
            const started = Date.now();
            const runtime = this.hooks.toolRuntime();
            const result: ToolResult = await executeTool(
              call.name,
              call.arguments ?? {},
              {
                ...runtime,
                lastCallerText: runtime.lastCallerText ?? this.lastCallerText,
                previousAgentText: runtime.previousAgentText ?? this.lastAgentText,
              },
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

        this.flushPinBuffer(true);
        let spokenBody = sanitizeForSpeech(this.spoken || assistantText) || assistantText;
        if (this.stripPinThisTurn) {
          spokenBody = stripPinRequests(spokenBody);
        }
        if (!spokenBody) {
          this.hooks.sendRelay(textToken("", true));
          this.turnCount += 1;
          settled = true;
          return;
        }
        if (isPinRequest(spokenBody)) this.notePinRequested();
        this.hooks.sendRelay(textToken("", true));
        this.heard = spokenBody;
        this.committedSpeech = spokenBody;
        this.lastAgentText = spokenBody;
        this.turnCount += 1;
        this.messages.push({ role: "assistant", content: spokenBody });
        await this.hooks.onTranscript("agent", spokenBody);
        settled = true;
        return;
      }
      const fallback = "I need a moment. Please repeat the last request.";
      this.hooks.sendRelay(textToken(fallback, true));
      this.committedSpeech = fallback;
      await this.hooks.onTranscript("agent", fallback);
      settled = true;
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : "The commander hit an internal error.";
      this.hooks.sendRelay(textToken("I hit a temporary fault. Please repeat that.", true));
      await this.hooks.onTranscript("system", message);
      settled = true;
    } finally {
      if (!settled && !this.interruptedHeard) {
        await this.hooks.onTranscript("agent", "", { clearPartial: true });
      }
      if (this.abort?.signal === signal) this.abort = null;
      this.turnActive = false;
    }
  }
}
