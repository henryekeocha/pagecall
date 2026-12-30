import type { LlmClient } from "../llm/types";
import {
  callerAskedForDetail,
  isHoldingOpener,
  joinSpeech,
  limitVoiceReply,
  normalizeSpokenText,
  normalizeCallerSpeech,
  redactInternalConfig,
  restoreSentenceSpacing,
  sanitizeForSpeech,
  sanitizeSpeechDelta,
  splitSpeakableSpeech,
  spokenPrefixForHeard,
  trimToCompleteSentences,
} from "../llm/prompt";
import type { ChatMessage, LlmToolCall } from "../types";
import { auditArgs, executeTool, type ToolResult, type ToolRuntime } from "../tools/execute";
import { holdingLine } from "./ack";
import { extractPin, verifyPin } from "../tools/pin";
import {
  isPinFollowOn,
  isPinRequest,
  looksLikePinAskFragment,
  pinAskAllowed,
  splitSpokenSentences,
  stripPinRequests,
} from "./pin-speech";
import { relayDiagnostic } from "./diagnostics";

const MAX_CALL_MESSAGES = 80;
const MAX_MESSAGE_CHARS = 1200;
import { parseRelayMessage, textToken, type RelayInbound } from "./protocol";

export interface SessionSnapshot {
  messages: ChatMessage[];
  spoken: string;
  committedSpeech: string;
  lastAck: string;
  lastCallerText: string;
  lastAgentText: string;
  turnCount: number;
  pinRequested: boolean;
  interruptedHeard: string;
}

export interface SessionHooks {
  sendRelay: (payload: unknown) => void;
  onTranscript: (
    role: "caller" | "agent" | "system",
    text: string,
    extra?: { interrupted?: boolean; partial?: boolean; clearPartial?: boolean; replaceLast?: boolean },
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
  private setupInFlight: Promise<void> | null = null;
  private promptChain = Promise.resolve();
  private speechHold = "";
  private pendingSentence = "";
  private truncatedReply = false;
  private dropPinFollowOn = false;
  private lastRelayAt: number | null = null;
  private allowDetail = false;
  private holdingPrefix = "";
  private answerSpoken = "";
  private generation = 0;
  private activeGeneration = 0;
  private heldOpener = "";
  private capReached = false;
  private rollbackSucceeded = false;
  private postmortemSaved = false;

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
    this.generation += 1;
    if (this.abort) {
      this.abort.abort(reason);
      this.abort = null;
    }
    this.turnActive = false;
    this.clearSpeechBuffer();
  }

  private clearSpeechBuffer(): void {
    this.speechHold = "";
    this.pendingSentence = "";
    this.pinSentence = "";
  }

  clearSpoken(): void {
    this.spoken = "";
    this.committedSpeech = "";
    this.speechHold = "";
    this.pendingSentence = "";
  }

  snapshot(): SessionSnapshot {
    this.boundHistory();
    return {
      messages: this.messages.map((message) => ({ ...message })),
      spoken: this.spoken,
      committedSpeech: this.committedSpeech,
      lastAck: this.lastAck,
      lastCallerText: this.lastCallerText,
      lastAgentText: this.lastAgentText,
      turnCount: this.turnCount,
      pinRequested: this.pinRequested,
      interruptedHeard: this.interruptedHeard,
    };
  }

  restore(snapshot: SessionSnapshot): void {
    this.messages = snapshot.messages.map((message) => ({ ...message }));
    this.spoken = snapshot.spoken;
    this.committedSpeech = snapshot.committedSpeech;
    this.lastAck = snapshot.lastAck;
    this.lastCallerText = snapshot.lastCallerText;
    this.lastAgentText = snapshot.lastAgentText;
    this.turnCount = snapshot.turnCount;
    this.pinRequested = snapshot.pinRequested;
    this.interruptedHeard = snapshot.interruptedHeard;
    this.boundHistory();
  }

  private boundHistory(): void {
    const system = this.messages[0]?.role === "system" ? [this.messages[0]] : [];
    const rest = (system.length ? this.messages.slice(1) : this.messages).map((message) => ({
      ...message,
      content:
        message.content.length > MAX_MESSAGE_CHARS
          ? `${message.content.slice(0, MAX_MESSAGE_CHARS).trim()}…`
          : message.content,
    }));
    let kept = rest;
    if (kept.length > MAX_CALL_MESSAGES) {
      let start = kept.length - MAX_CALL_MESSAGES;
      while (start > 0 && kept[start]?.role !== "user") start -= 1;
      if (kept[start]?.role !== "user") start = 0;
      kept = kept.slice(start);
    }
    while (kept.length > 0 && kept[0]?.role !== "user") kept = kept.slice(1);
    this.messages = [...system, ...kept];
  }

  async handleRaw(raw: string): Promise<void> {
    const message = parseRelayMessage(raw);
    const at = Date.now();
    const sincePreviousMs = this.lastRelayAt === null ? null : at - this.lastRelayAt;
    this.lastRelayAt = at;
    if (!message) {
      console.log(JSON.stringify({ event: "conversation_relay", type: "unrecognized", at, sincePreviousMs }));
      await this.hooks.onTranscript("system", "Ignored an unrecognized ConversationRelay message.");
      return;
    }
    console.log(JSON.stringify(relayDiagnostic(message, { at, sincePreviousMs })));
    await this.handle(message);
  }

  async handle(message: RelayInbound): Promise<void> {
    if (message.type === "interrupt") {
      await this.handleNow(message);
      return;
    }
    if (message.type === "setup") {
      const setup = this.handleNow(message);
      this.setupInFlight = setup;
      try {
        await setup;
      } finally {
        if (this.setupInFlight === setup) this.setupInFlight = null;
      }
      return;
    }
    if (this.setupInFlight) await this.setupInFlight;
    if (message.type === "prompt" || message.type === "dtmf") {
      this.abortInFlight("new-prompt");
      const run = this.promptChain.then(() => this.handleNow(message));
      this.promptChain = run.catch(() => undefined);
      await run;
      return;
    }
    await this.handleNow(message);
  }

  private async handleNow(message: RelayInbound): Promise<void> {
    switch (message.type) {
      case "setup":
        await this.hooks.onSetup(message);
        if (message.connectionType !== "reconnect" || this.messages.length === 0) {
          this.messages = [{ role: "system", content: this.hooks.systemPrompt() }];
        }
        this.pinRequested = this.pinRequested || Boolean(this.hooks.pinAlreadyRequested?.());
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
    const intended = normalizeCallerSpeech(text);
    this.lastCallerText = intended;
    await this.hooks.onTranscript("caller", text);
    this.messages.push({ role: "user", content: intended });
    await this.runTurn();
  }

  private normalizeHeard(text: string): string {
    return restoreSentenceSpacing(text.replace(/\s+/g, " ").trim());
  }

  private heardWithSpokenLead(heard: string): string {
    const spoken = this.normalizeHeard(this.spoken || this.committedSpeech || this.lastAgentText);
    if (!spoken) return heard;
    if (!heard) return spoken;
    const matched = spokenPrefixForHeard(spoken, heard);
    if (matched) return matched;
    if (spoken === heard || spoken.startsWith(heard)) return spoken.startsWith(heard) ? heard : spoken;
    const index = spoken.toLowerCase().indexOf(heard.toLowerCase());
    if (index > 0) return spoken.slice(0, index + heard.length).trim();
    if (heard.toLowerCase().includes(spoken.toLowerCase())) return spoken;
    return heard;
  }

  private async handleInterrupt(utterance: string): Promise<void> {
    const playbackFinished = !this.turnActive && Boolean(this.committedSpeech || this.lastAgentText);
    const heard = trimToCompleteSentences(
      this.heardWithSpokenLead(
        this.normalizeHeard(utterance || this.spoken || this.committedSpeech || this.lastAgentText),
      ),
    ) || this.heardWithSpokenLead(
      this.normalizeHeard(utterance || this.spoken || this.committedSpeech || this.lastAgentText),
    );
    this.abortInFlight("barge-in");
    this.heard = heard;
    await this.hooks.onBargeIn(heard);
    if (!heard) {
      await this.hooks.onTranscript("agent", "", { clearPartial: true });
      return;
    }
    if (heard === this.interruptedHeard) {
      await this.hooks.onTranscript("agent", "", { clearPartial: true });
      return;
    }
    this.interruptedHeard = heard;
    const last = this.messages.at(-1);
    if (last?.role === "assistant" && !last.toolCalls) {
      last.content = heard;
    } else {
      this.messages.push({ role: "assistant", content: heard });
    }
    await this.hooks.onTranscript("agent", heard, {
      interrupted: true,
      replaceLast: playbackFinished,
    });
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

  private notePinRequested(): void {
    this.pinRequested = true;
    this.hooks.markPinRequested?.();
  }

  private shouldStripPinRequests(): boolean {
    return !pinAskAllowed({
      callerText: this.lastCallerText,
      expectedPin: this.hooks.toolRuntime().pin,
    });
  }

  private emitSpeech(delta: string, allowHolding = false): void {
    if (!delta || this.activeGeneration !== this.generation) return;
    const sentence = normalizeSpokenText(delta.trim());
    delta = delta.startsWith(" ") ? ` ${sentence}` : sentence;
    if (!allowHolding && !this.answerSpoken && isHoldingOpener(sentence)) {
      this.heldOpener = sentence;
      return;
    }
    if (this.heldOpener && !this.answerSpoken) this.heldOpener = "";
    const nextAnswer = joinSpeech(this.answerSpoken, delta).trim();
    const holdingWords = this.holdingPrefix.trim()
      ? this.holdingPrefix.trim().split(/\s+/).filter(Boolean).length
      : 0;
    const answerBudget = this.allowDetail ? 80 : Math.min(35, Math.max(8, 40 - holdingWords));
    const recoveryBudget = this.rollbackSucceeded && this.postmortemSaved && !allowHolding;
    const allowed = limitVoiceReply(nextAnswer, this.allowDetail, answerBudget);
    if (recoveryBudget && this.answerSpoken && allowed === nextAnswer) {
      this.capReached = true;
      this.abort?.abort("cap");
      return;
    }
    if (allowed !== nextAnswer) {
      this.capReached = true;
      this.abort?.abort("cap");
      return;
    }
    this.answerSpoken = nextAnswer;
    const joined = joinSpeech(this.spoken, delta);
    const outbound = joined.slice(this.spoken.length);
    this.spoken = joined;
    if (outbound) this.hooks.sendRelay(textToken(outbound, false));
    if (isPinRequest(this.spoken)) this.notePinRequested();
  }

  private releaseHeldOpenerIfAlone(): void {
    if (!this.heldOpener || this.answerSpoken) return;
    const opener = this.heldOpener;
    this.heldOpener = "";
    this.emitSpeech(opener.endsWith(" ") ? opener : `${opener} `, true);
  }

  private flushPinBuffer(force: boolean): void {
    if (!this.pinSentence) return;
    const { complete, rest } = splitSpokenSentences(this.pinSentence);
    const pending = force ? [...complete, rest] : complete;
    this.pinSentence = force ? "" : rest;
    for (const sentence of pending) {
      if (!sentence) continue;
      if (this.stripPinThisTurn && (isPinRequest(sentence) || looksLikePinAskFragment(sentence))) {
        this.dropPinFollowOn = true;
        continue;
      }
      if (this.stripPinThisTurn && this.dropPinFollowOn && isPinFollowOn(sentence)) continue;
      this.dropPinFollowOn = false;
      this.emitSpeech(sentence);
    }
  }

  private speakDelta(delta: string, flush = false): void {
    if (this.activeGeneration !== this.generation) return;
    this.speechHold += delta;
    const { speak, hold } = splitSpeakableSpeech(this.speechHold, flush);
    this.speechHold = hold;
    const spoken = sanitizeSpeechDelta(speak);
    if (!spoken) return;
    if (!this.stripPinThisTurn) {
      this.pendingSentence = joinSpeech(this.pendingSentence, spoken);
      const { complete, rest } = splitSpokenSentences(this.pendingSentence);
      this.pendingSentence = rest;
      for (const sentence of complete) this.emitSpeech(sentence);
      return;
    }
    this.pinSentence = joinSpeech(this.pinSentence, spoken);
    this.flushPinBuffer(false);
  }

  private async speakAck(text: string): Promise<void> {
    if (!text || text === this.lastAck) return;
    this.lastAck = text;
    this.holdingPrefix = text;
    const token = this.spoken ? ` ${text} ` : `${text} `;
    this.spoken = joinSpeech(this.spoken, token);
    this.hooks.sendRelay(textToken(token, false));
    await this.hooks.onTranscript("agent", this.spoken, { partial: true });
  }

  private async runTurn(): Promise<void> {
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.activeGeneration = this.generation;
    this.turnActive = true;
    this.heldOpener = "";
    this.capReached = false;
    this.rollbackSucceeded = false;
    this.postmortemSaved = this.messages.some((message) =>
      /postmortem summary logged|postmortem summary saved|saved in the War Room/i.test(message.content),
    );
    this.spoken = "";
    this.pinSentence = "";
    this.speechHold = "";
    this.pendingSentence = "";
    this.truncatedReply = false;
    this.dropPinFollowOn = false;
    this.interruptedHeard = "";
    this.stripPinThisTurn = this.shouldStripPinRequests();
    this.holdingPrefix = "";
    this.answerSpoken = "";
    this.allowDetail = callerAskedForDetail(this.lastCallerText);
    this.lastAck = "";
    let assistantText = "";
    let pendingTools: LlmToolCall[] = [];
    let settled = false;
    let acknowledged = false;
    const holdTimer = setTimeout(() => {
      if (signal.aborted || this.spoken || acknowledged) return;
      const line = holdingLine(this.lastCallerText, this.turnCount, this.lastAck);
      if (!line) return;
      acknowledged = true;
      void this.speakAck(line);
    }, 1800);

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
        this.boundHistory();

        for await (const event of this.llm.stream({ messages: this.messages, signal })) {
          if (signal.aborted && !this.capReached) return;
          if (this.capReached) break;
          if (event.type === "token") {
            assistantText = joinSpeech(assistantText, event.token);
            this.speakDelta(event.token);
            const preview = joinSpeech(this.spoken, this.pendingSentence).trim();
            if (preview) {
              await this.hooks.onTranscript("agent", preview, { partial: true });
            }
          } else if (event.type === "tool_calls") {
            pendingTools = event.calls;
          } else if (event.type === "done" && event.stopReason === "max_tokens") {
            this.truncatedReply = true;
          }
        }

        if (signal.aborted && !this.capReached) return;

        if (pendingTools.length > 0 && !this.capReached) {
          const runtimeBeforeTools = this.hooks.toolRuntime();
          const mutating = pendingTools.find((tool) => tool.name === "rollback_deployment" || tool.name === "scale_deployment");
          const pinValue =
            typeof mutating?.arguments?.pin === "string"
              ? mutating.arguments.pin
              : extractPin(this.lastCallerText) ?? "";
          if (mutating && verifyPin(pinValue, runtimeBeforeTools.pin).ok && !/PIN confirmed/i.test(this.spoken)) {
            await this.speakAck(
              mutating.name === "scale_deployment"
                ? "PIN confirmed, scaling now."
                : "PIN confirmed, rolling back now.",
            );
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
            if (call.name === "rollback_deployment" && result.ok) this.rollbackSucceeded = true;
            if ((call.name === "log_postmortem" || call.name === "send_postmortem_sms") && result.ok) {
              this.postmortemSaved = true;
            }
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

        if (!this.capReached) {
          this.speakDelta("", true);
          this.flushPinBuffer(!this.truncatedReply);
        }
        if (this.truncatedReply || this.capReached) {
          this.pendingSentence = "";
          this.pinSentence = "";
        } else if (this.pendingSentence.trim()) {
          this.emitSpeech(this.pendingSentence);
          this.pendingSentence = "";
        }
        this.releaseHeldOpenerIfAlone();
        if (
          this.rollbackSucceeded &&
          this.postmortemSaved &&
          !/postmortem/i.test(this.answerSpoken)
        ) {
          this.emitSpeech("I've saved the postmortem in the War Room.", true);
        }
        let spokenBody = sanitizeForSpeech(this.spoken);
        if (!spokenBody && !this.stripPinThisTurn) {
          const fallbackAnswer = limitVoiceReply(
            sanitizeForSpeech(assistantText) || assistantText,
            this.allowDetail,
          );
          if (fallbackAnswer) this.emitSpeech(fallbackAnswer);
          spokenBody = sanitizeForSpeech(this.spoken);
        }
        if (this.truncatedReply && !this.capReached) {
          const complete = trimToCompleteSentences(this.answerSpoken);
          if (complete && complete !== this.answerSpoken) {
            this.answerSpoken = complete;
            this.spoken = joinSpeech(this.holdingPrefix, complete);
          }
          spokenBody = sanitizeForSpeech(this.spoken);
        } else if (spokenBody && !/[.!?]$/.test(spokenBody.trim())) {
          this.emitSpeech(".");
          spokenBody = sanitizeForSpeech(this.spoken);
        }
        if (!spokenBody) {
          spokenBody = this.stripPinThisTurn
            ? "The new revision is still the problem. Tell me what you want to check next."
            : "I am still here.";
          this.emitSpeech(spokenBody);
          spokenBody = sanitizeForSpeech(this.spoken) || spokenBody;
        }
        if (this.stripPinThisTurn) {
          const stripped = stripPinRequests(this.answerSpoken);
          if (stripped && stripped !== this.answerSpoken) {
            this.answerSpoken = stripped;
            this.spoken = this.holdingPrefix ? joinSpeech(this.holdingPrefix, stripped) : stripped;
          }
          spokenBody = sanitizeForSpeech(this.spoken) || spokenBody;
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
    } catch {
      if (signal.aborted) return;
      this.speakDelta("", true);
      this.flushPinBuffer(true);
      if (!this.truncatedReply && this.pendingSentence.trim()) {
        this.emitSpeech(this.pendingSentence);
        this.pendingSentence = "";
      }
      const spokenBody = sanitizeForSpeech(this.spoken);
      this.hooks.sendRelay(textToken("I hit a temporary fault. Please repeat that.", true));
      if (spokenBody) await this.hooks.onTranscript("agent", spokenBody);
      await this.hooks.onTranscript("system", "The commander hit a temporary fault.");
      settled = true;
    } finally {
      clearTimeout(holdTimer);
      if (!settled && !this.interruptedHeard) {
        await this.hooks.onTranscript("agent", "", { clearPartial: true });
      }
      if (this.abort?.signal === signal) this.abort = null;
      this.turnActive = false;
    }
  }
}
