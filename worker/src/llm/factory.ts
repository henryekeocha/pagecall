import type { AppConfig } from "../config";
import { resolveLlmProvider } from "../config";
import type { FetchImpl } from "../fetch";
import { AnthropicClient } from "./anthropic";
import { DemoSreClient } from "./demo";
import { OpenAiClient } from "./openai";
import type { LlmClient } from "./types";

export function createLlmClient(config: AppConfig, fetchImpl?: FetchImpl): LlmClient {
  const provider = resolveLlmProvider(config);
  if (provider === "openai") {
    if (!config.openaiApiKey) {
      throw new Error("LLM_PROVIDER is openai but OPENAI_API_KEY is missing.");
    }
    return new OpenAiClient(
      config.openaiApiKey,
      config.llmModel,
      fetchImpl,
      config.postmortemSmsEnabled,
    );
  }
  if (provider === "anthropic") {
    if (!config.anthropicApiKey) {
      throw new Error("LLM_PROVIDER is anthropic but ANTHROPIC_API_KEY is missing.");
    }
    return new AnthropicClient(
      config.anthropicApiKey,
      config.llmModel,
      fetchImpl,
      config.postmortemSmsEnabled,
    );
  }
  return new DemoSreClient();
}
