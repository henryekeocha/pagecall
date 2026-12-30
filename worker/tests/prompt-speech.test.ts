import { describe, expect, it } from "vitest";
import {
  buildSystemPrompt,
  redactInternalConfig,
  sanitizeForSpeech,
  sanitizeSpeechDelta,
  joinSpeech,
  normalizeCallerSpeech,
  restoreSentenceSpacing,
  limitVoiceReply,
  speakUpperSnakeIdentifiers,
  spokenPrefixForHeard,
  splitSpeakableSpeech,
  trimToCompleteSentences,
} from "../src/llm/prompt";
import { anthropicTools, openaiTools, toolDefinitions } from "../src/tools/definitions";

describe("speech sanitizer and postmortem prompt", () => {
  it("speaks UPPER_SNAKE_CASE identifiers as separate words", () => {
    expect(speakUpperSnakeIdentifiers("CHECKOUT_DB_DSN")).toBe("checkout DB DSN");
    expect(sanitizeForSpeech("missing CHECKOUT_DB_DSN on boot")).toBe(
      "missing checkout DB DSN on boot",
    );
    expect(sanitizeForSpeech("missing CHECKOUT DB DSN. checkout-api is failing.")).toBe(
      "missing checkout DB DSN. Checkout-api is failing.",
    );
    expect(sanitizeForSpeech("checkout-api is failing.")).toBe("Checkout-api is failing.");
    expect(sanitizeForSpeech("missing CHECKOUT_DB_DSN")).not.toContain("CHECKOUTDBDSN");
    expect(sanitizeSpeechDelta("CHECKOUT_DB_DSN ")).toBe("checkout DB DSN ");
    expect(sanitizeSpeechDelta("_")).toBe(" ");
  });

  it("keeps streamed whitespace while preserving identifier spacing", () => {
    expect(sanitizeSpeechDelta(" 3.")).toBe(" 3.");
    expect(sanitizeSpeechDelta("0 o")).toBe("0 o");
    expect(sanitizeSpeechDelta("f 3.")).toBe("f 3.");
  });

  it("does not insert spaces inside version numbers or decimals", () => {
    expect(joinSpeech("v2.", "0.0-rc1")).toBe("v2.0.0-rc1");
    expect(joinSpeech("open the database connection pool.", "27 alpine image.")).toBe(
      "open the database connection pool. 27 alpine image.",
    );
    expect(joinSpeech("revision 3.", "14 is ready.")).toBe("revision 3.14 is ready.");
    expect(restoreSentenceSpacing("fault injection for checkout-api v2.0.0-rc1")).toBe(
      "fault injection for checkout-api v2.0.0-rc1",
    );
    expect(restoreSentenceSpacing("looping.It fails")).toBe("looping. It fails");
    expect(
      spokenPrefixForHeard(
        "Looking at the logs now. The change cause is v2.0.0-rc1.",
        "The change cause is v2. 0.0-rc1.",
      ),
    ).toBe("Looking at the logs now. The change cause is v2.0.0-rc1.");
  });

  it("does not leak internal configuration names into speech", () => {
    expect(redactInternalConfig("POSTMORTEM_SMS_ENABLED is false")).toBe(
      "internal configuration is false",
    );
    expect(sanitizeForSpeech("skipped because POSTMORTEM_SMS_ENABLED is false")).not.toMatch(
      /POSTMORTEM_SMS_ENABLED/,
    );
  });

  it("tells the commander to log the War Room summary and skip escalation after healthy recovery when SMS is off", () => {
    const prompt = buildSystemPrompt({
      incidentId: "INC-1",
      service: "checkout-api",
      postmortemSmsEnabled: false,
    });
    expect(prompt).toMatch(/log_postmortem/);
    expect(prompt).toMatch(/Do not mention text messages, SMS/);
    expect(prompt).toMatch(/do not suggest escalation/);
    expect(prompt).toMatch(/cannot page a person directly yet|Never say a human commander has taken the incident/);
    expect(prompt).toMatch(/short natural goodbye/);
    expect(prompt).not.toMatch(/offer a short postmortem SMS/);
    expect(prompt).not.toMatch(/1234/);
    expect(prompt).toMatch(/Never use template labels/);
    expect(prompt).toMatch(/Do not apologize for being interrupted/);
    expect(prompt).toMatch(/run the tool in the same turn/);
  });

  it("keeps natural openers and trims only incomplete trailing fragments", () => {
    expect(sanitizeForSpeech("Right now, three pods are serving.")).toBe(
      "Right now, three pods are serving.",
    );
    expect(sanitizeForSpeech("Okay, rolling that back now.")).toBe("Okay, rolling that back now.");
    expect(trimToCompleteSentences("The recorded change cause is missing the chec")).toBe("");
    expect(
      trimToCompleteSentences("Revision 36 used nginx. The recorded change cause is missing the chec"),
    ).toBe("Revision 36 used nginx.");
    expect(trimToCompleteSentences("The change cause is v2.0.0-rc1, missing the chec")).toBe("");
    expect(
      trimToCompleteSentences("Looking at the logs now. The change cause is v2.0.0-rc1, missing the chec"),
    ).toBe("Looking at the logs now.");
    expect(normalizeCallerSpeech("What is CrashLoopBing in checkout API?")).toBe(
      "What is crash looping in checkout API?",
    );
    expect(normalizeCallerSpeech("Can you check the air logs first?")).toBe(
      "Can you check the error logs first?",
    );
    expect(splitSpeakableSpeech("missing CHECKOUT_DB", false)).toEqual({
      speak: "missing ",
      hold: "CHECKOUT_DB",
    });
    expect(
      limitVoiceReply(
        "Revision 37 is failing. The new pod is missing checkout DB DSN. Three older pods are still serving.",
        false,
      ),
    ).toBe("Revision 37 is failing. The new pod is missing checkout DB DSN.");
    expect(
      limitVoiceReply(
        "The logs show the new pod exits at startup because checkout DB DSN is missing and the process panics before it can serve traffic. Revision 55 is also running busybox instead of the nginx image from the previous healthy revision.",
        false,
      ),
    ).toBe(
      "The logs show the new pod exits at startup because checkout DB DSN is missing and the process panics before it can serve traffic.",
    );
  });

  it("asks the commander to diagnose misheard crash-loop and error-log requests", () => {
    const prompt = buildSystemPrompt({
      incidentId: "INC-1",
      service: "checkout-api",
    });
    expect(prompt).toMatch(/CrashLoopBing/);
    expect(prompt).toMatch(/air logs/);
    expect(prompt).toMatch(/lead with the diagnosis/);
    expect(prompt).toMatch(/Everything you write is spoken to the caller/);
    expect(prompt).toMatch(/no way to contact a person from that page/);
    expect(prompt).toMatch(/do not ask for the PIN until the caller wants to proceed/);
    expect(prompt).toMatch(/roughly 35 words/);
    expect(prompt).toMatch(/plain on-call phrasing/);
    expect(prompt).toMatch(/separate short sentences/);
    expect(prompt).toMatch(/already saved in the War Room, along with the rollback details/);
    expect(prompt).toMatch(/busybox image instead of the app image/);
    expect(prompt).toMatch(/rolled back to the last good version/);
    expect(prompt).toMatch(/Do not define crash looping/);
    expect(prompt).toMatch(/Let me put that plainly/);
  });

  it("keeps the SMS offer when postmortem delivery is enabled", () => {
    const prompt = buildSystemPrompt({
      incidentId: "INC-1",
      service: "checkout-api",
      postmortemSmsEnabled: true,
    });
    expect(prompt).toMatch(/offer a short postmortem SMS/);
  });

  it("describes the postmortem tool without SMS when delivery is disabled", () => {
    const disabled = toolDefinitions({ postmortemSmsEnabled: false }).find(
      (tool) => tool.name === "log_postmortem",
    );
    const enabled = openaiTools({ postmortemSmsEnabled: true }).find(
      (tool) => tool.function.name === "send_postmortem_sms",
    );
    const anthropic = anthropicTools({ postmortemSmsEnabled: false }).find(
      (tool) => tool.name === "log_postmortem",
    );
    expect(disabled?.description).toMatch(/War Room/);
    expect(disabled?.description).toMatch(/Do not mention SMS/);
    expect(enabled?.function.description).toMatch(/SMS/);
    expect(anthropic?.description).toMatch(/Do not mention SMS/);
  });
});
