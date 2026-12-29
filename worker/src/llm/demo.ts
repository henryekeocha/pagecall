import type { ChatMessage } from "../types";
import { extractPin } from "../tools/pin";
import {
  callerAskedForHuman,
  HANDOFF_SPOKEN,
  isAmbiguousHandoff,
  isClosingRemark,
} from "../twilio/ack";
import type { LlmClient, LlmStreamEvent, LlmStreamRequest } from "./types";

function lastUser(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") return messages[i]?.content ?? "";
  }
  return "";
}

function previousAssistant(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") continue;
    if (messages[i]?.role === "assistant" && messages[i]?.content) return messages[i]?.content ?? "";
  }
  return "";
}

function lastToolSinceUser(messages: ChatMessage[]): ChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === "user") return undefined;
    if (message.role === "tool") return message;
  }
  return undefined;
}

function historyText(messages: ChatMessage[]): string {
  return messages.map((message) => message.content).join(" ");
}

function spokenTokens(text: string): string[] {
  return text.split(/(\s+)/).filter((part) => part.length > 0);
}

export class DemoSreClient implements LlmClient {
  readonly provider = "demo" as const;

  async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamEvent> {
    if (request.signal?.aborted) return;
    const tool = lastToolSinceUser(request.messages);
    const rawUser = lastUser(request.messages);
    const user = rawUser.toLowerCase();
    const pin = extractPin(rawUser);
    const history = historyText(request.messages);
    const postmortemDone = /postmortem summary logged|logged the postmortem/i.test(history);

    if (tool) {
      const reply = replyAfterTool(tool.name ?? "", tool.content, pin, postmortemDone);
      yield* emit(reply, request.signal);
      return;
    }

    if (isClosingRemark(rawUser)) {
      yield* emit(
        postmortemDone
          ? "You're welcome. Checkout API is stable, and the notes are already on the incident page."
          : "You're welcome. I'll stay here if you need anything else.",
        request.signal,
      );
      return;
    }

    if (!user || (/^(hello|hi|hey)\b|\b(calling|incident|sev1)\b/.test(user) && user.length < 80)) {
      yield* emit(
        "This is the incident commander. Checkout API looks like a SEV1. I can inspect cluster health now. Say the word and I will start.",
        request.signal,
      );
      return;
    }

    if (callerAskedForHuman(rawUser, previousAssistant(request.messages))) {
      yield {
        type: "tool_calls",
        calls: [
          {
            id: "demo-escalate",
            name: "escalate_to_human",
            arguments: { reason: rawUser },
          },
        ],
      };
      yield { type: "done" };
      return;
    }

    if (isAmbiguousHandoff(rawUser)) {
      yield* emit(
        "Do you want me to save a handoff on the incident page for the on-call engineer, or should I keep working this myself?",
        request.signal,
      );
      return;
    }

    if (/recheck health|check health/.test(user) && /postmortem/.test(user)) {
      yield {
        type: "tool_calls",
        calls: [{ id: "demo-health", name: "get_cluster_health", arguments: {} }],
      };
      yield { type: "done" };
      return;
    }

    if (/sms|postmortem|text me/.test(user)) {
      if (postmortemDone) {
        yield* emit("The postmortem is already logged on the incident page.", request.signal);
        return;
      }
      yield {
        type: "tool_calls",
        calls: [
          {
            id: "demo-sms",
            name: "log_postmortem",
            arguments: {
              summary: "SEV1 checkout-api recovered after rollback of the bad v2 rollout.",
            },
          },
        ],
      };
      yield { type: "done" };
      return;
    }

    if (/scale/.test(user)) {
      if (!pin) {
        yield* emit(
          "Scaling is a mutating action. Read back the 4-digit confirmation PIN from the War Room, then tell me the replica count.",
          request.signal,
        );
        return;
      }
      const replicasMatch = user.match(/\b(\d{1,2})\b/);
      yield {
        type: "tool_calls",
        calls: [
          {
            id: "demo-scale",
            name: "scale_deployment",
            arguments: {
              deployment: "checkout-api",
              replicas: replicasMatch ? Number(replicasMatch[1]) : 3,
              pin,
            },
          },
        ],
      };
      yield { type: "done" };
      return;
    }

    if (/roll ?back|roll it back|undo|previous revision|revert/.test(user) || pin) {
      if (!pin) {
        yield* emit(
          "I can roll checkout-api back to the previous revision. First read me the 4-digit confirmation PIN from the War Room.",
          request.signal,
        );
        return;
      }
      yield {
        type: "tool_calls",
        calls: [
          {
            id: "demo-rollback",
            name: "rollback_deployment",
            arguments: { deployment: "checkout-api", pin },
          },
        ],
      };
      yield { type: "done" };
      return;
    }

    if (/log|error|crash|why|cause/.test(user)) {
      yield {
        type: "tool_calls",
        calls: [{ id: "demo-logs", name: "read_error_logs", arguments: {} }],
      };
      yield { type: "done" };
      return;
    }

    if (/deploy|revision|rollout|image/.test(user)) {
      yield {
        type: "tool_calls",
        calls: [{ id: "demo-deploys", name: "inspect_recent_deploys", arguments: {} }],
      };
      yield { type: "done" };
      return;
    }

    if (/status|health|ready|replica|check/.test(user)) {
      yield {
        type: "tool_calls",
        calls: [{ id: "demo-health", name: "get_cluster_health", arguments: {} }],
      };
      yield { type: "done" };
      return;
    }

    yield* emit("What should I check next: health, logs, or the latest deploy?", request.signal);
  }
}

function replyAfterTool(
  name: string,
  content: string,
  pin: string | null,
  postmortemDone: boolean,
): string {
  if (name === "get_cluster_health") {
    if (/unhealthy|CrashLoop|0 of/i.test(content)) {
      return "Checkout API is down. Ready replicas are at zero and pods are crash looping. I can check the latest rollout and error logs next.";
    }
    return postmortemDone
      ? "Checkout API is still healthy. All desired replicas are ready."
      : "Checkout API is healthy. All desired replicas are ready.";
  }
  if (name === "inspect_recent_deploys") {
    return "The latest revision shipped a release candidate image. The previous revision was the last healthy build. A rollback is the fastest recovery if you confirm with the PIN.";
  }
  if (name === "read_error_logs") {
    return "The failing pods are exiting because CHECKOUT_DB_DSN is missing. That matches a bad config rollout. I recommend rollback. Read me the 4-digit PIN when you are ready.";
  }
  if (name === "rollback_deployment") {
    if (/blocked|did not match|required/i.test(content)) {
      return "Rollback is blocked. The confirmation PIN was missing or wrong. Please read the 4-digit PIN again.";
    }
    return "Rollback is in progress. Checkout API is returning to the previous healthy revision. I will confirm once replicas recover.";
  }
  if (name === "scale_deployment") {
    if (/blocked|did not match|required/i.test(content)) {
      return "Scale is blocked until the confirmation PIN matches.";
    }
    return "Scale request accepted. I am watching replica counts now.";
  }
  if (name === "escalate_to_human") {
    if (/not recorded|confirm/i.test(content)) {
      return "Do you want me to save a handoff on the incident page for the on-call engineer?";
    }
    return HANDOFF_SPOKEN;
  }
  if (name === "send_postmortem_sms" || name === "log_postmortem") {
    if (/SMS sent/i.test(content)) {
      return "I sent the postmortem SMS and logged the summary in the War Room.";
    }
    return "The postmortem summary is logged in the War Room.";
  }
  if (pin) {
    return "I heard the PIN. Tell me if you want rollback or scale.";
  }
  return "I have the latest tool result. Tell me how you want to proceed.";
}

async function* emit(text: string, signal?: AbortSignal): AsyncGenerator<LlmStreamEvent> {
  for (const token of spokenTokens(text)) {
    if (signal?.aborted) return;
    yield { type: "token", token };
  }
  yield { type: "done" };
}
