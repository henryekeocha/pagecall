import type { ChatMessage, LlmToolCall } from "../types";

export interface LlmStreamRequest {
  messages: ChatMessage[];
  signal?: AbortSignal;
}

export type LlmStreamEvent =
  | { type: "token"; token: string }
  | { type: "tool_calls"; calls: LlmToolCall[] }
  | { type: "done"; stopReason?: string };

export interface LlmClient {
  readonly provider: "openai" | "anthropic" | "demo";
  stream(request: LlmStreamRequest): AsyncIterable<LlmStreamEvent>;
}

export function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}
