import { resolveFetch, unboundFetch, type FetchImpl } from "../fetch";
import type { ChatMessage, LlmToolCall } from "../types";
import { anthropicTools } from "../tools/definitions";
import { iterateSseEvents } from "./sse";
import {
  parseToolArguments,
  type LlmClient,
  type LlmStreamEvent,
  type LlmStreamRequest,
} from "./types";

export const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-5-5";

export class AnthropicClient implements LlmClient {
  readonly provider = "anthropic" as const;
  private readonly fetchImpl: FetchImpl;

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    fetchImpl: FetchImpl = unboundFetch,
    private readonly postmortemSmsEnabled = false,
  ) {
    this.fetchImpl = resolveFetch(fetchImpl);
  }

  async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
    const { system, messages } = toAnthropicMessages(request.messages);
    const doFetch = this.fetchImpl;
    const response = await doFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.model || DEFAULT_ANTHROPIC_MODEL,
        max_tokens: 1200,
        thinking: { type: "disabled" },
        stream: true,
        system,
        tools: anthropicTools({ postmortemSmsEnabled: this.postmortemSmsEnabled }),
        messages,
      }),
      signal: request.signal,
    });
    if (!response.ok || !response.body) {
      const text = await response.text();
      throw new Error(`Anthropic request failed (${response.status}): ${text.slice(0, 240)}`);
    }

    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    let currentIndex = -1;
    let stopReason: string | undefined;

    for await (const event of iterateSseEvents(response.body, request.signal)) {
      if (request.signal?.aborted) return;
      if (!event.data) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = String(parsed.type ?? event.event);
      if (type === "message_delta") {
        const delta = parsed.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) stopReason = delta.stop_reason;
      }
      if (type === "content_block_start") {
        const block = parsed.content_block as
          | { type?: string; id?: string; name?: string }
          | undefined;
        const index = Number(parsed.index ?? 0);
        if (block?.type === "tool_use") {
          currentIndex = index;
          toolAcc.set(index, {
            id: block.id ?? `anthropic-tool-${index}`,
            name: block.name ?? "",
            args: "",
          });
        }
      } else if (type === "content_block_delta") {
        const delta = parsed.delta as
          | { type?: string; text?: string; partial_json?: string }
          | undefined;
        if (delta?.type === "text_delta" && delta.text) {
          yield { type: "token", token: delta.text };
        }
        if (delta?.type === "input_json_delta" && delta.partial_json) {
          const index = Number(parsed.index ?? currentIndex);
          const current = toolAcc.get(index);
          if (current) current.args += delta.partial_json;
        }
      }
    }

    if (toolAcc.size > 0) {
      const calls: LlmToolCall[] = [...toolAcc.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, value]) => ({
          id: value.id,
          name: value.name,
          arguments: parseToolArguments(value.args),
        }))
        .filter((call) => call.name);
      if (calls.length) yield { type: "tool_calls", calls };
    }
    yield { type: "done", stopReason };
  }
}

function toAnthropicMessages(messages: ChatMessage[]): {
  system: string;
  messages: Array<{ role: "user" | "assistant"; content: unknown }>;
} {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");
  const converted: Array<{ role: "user" | "assistant"; content: unknown }> = [];

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      converted.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: message.toolCallId,
            content: message.content,
          },
        ],
      });
      continue;
    }
    if (message.role === "assistant" && message.toolCalls?.length) {
      const content: unknown[] = [];
      if (message.content) content.push({ type: "text", text: message.content });
      for (const call of message.toolCalls) {
        content.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: call.arguments ?? {},
        });
      }
      converted.push({ role: "assistant", content });
      continue;
    }
    converted.push({
      role: message.role === "assistant" ? "assistant" : "user",
      content: message.content,
    });
  }

  return { system, messages: converted };
}
