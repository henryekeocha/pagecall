import { resolveFetch, unboundFetch, type FetchImpl } from "../fetch";
import type { ChatMessage, LlmToolCall } from "../types";
import { openaiTools } from "../tools/definitions";
import { iterateSse } from "./sse";
import {
  parseToolArguments,
  type LlmClient,
  type LlmStreamEvent,
  type LlmStreamRequest,
} from "./types";

interface OpenAiToolDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

export class OpenAiClient implements LlmClient {
  readonly provider = "openai" as const;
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
    const doFetch = this.fetchImpl;
    const response = await doFetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.model || "gpt-4o-mini",
        stream: true,
        temperature: 0.3,
        tools: openaiTools({ postmortemSmsEnabled: this.postmortemSmsEnabled }),
        messages: request.messages.map(toOpenAiMessage),
      }),
      signal: request.signal,
    });
    if (!response.ok || !response.body) {
      const text = await response.text();
      throw new Error(`OpenAI request failed (${response.status}): ${text.slice(0, 240)}`);
    }

    const toolAcc = new Map<number, { id: string; name: string; args: string }>();

    for await (const data of iterateSse(response.body, request.signal)) {
      if (request.signal?.aborted) return;
      if (!data || data === "[DONE]") continue;
      let parsed: {
        choices?: Array<{
          delta?: { content?: string; tool_calls?: OpenAiToolDelta[] };
          finish_reason?: string | null;
        }>;
      };
      try {
        parsed = JSON.parse(data) as typeof parsed;
      } catch {
        continue;
      }
      const choice = parsed.choices?.[0];
      const token = choice?.delta?.content;
      if (token) yield { type: "token", token };
      for (const delta of choice?.delta?.tool_calls ?? []) {
        const index = delta.index ?? 0;
        const current = toolAcc.get(index) ?? { id: "", name: "", args: "" };
        if (delta.id) current.id = delta.id;
        if (delta.function?.name) current.name = delta.function.name;
        if (delta.function?.arguments) current.args += delta.function.arguments;
        toolAcc.set(index, current);
      }
    }

    if (toolAcc.size > 0) {
      const calls: LlmToolCall[] = [...toolAcc.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, value], index) => ({
          id: value.id || `openai-tool-${index}`,
          name: value.name,
          arguments: parseToolArguments(value.args),
        }))
        .filter((call) => call.name);
      if (calls.length) yield { type: "tool_calls", calls };
    }
    yield { type: "done" };
  }
}

function toOpenAiMessage(message: ChatMessage): Record<string, unknown> {
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolCallId,
      content: message.content,
    };
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    return {
      role: "assistant",
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments ?? {}),
        },
      })),
    };
  }
  return { role: message.role, content: message.content };
}
