import { describe, expect, it } from "vitest";
import {
  buildSystemPrompt,
  redactInternalConfig,
  sanitizeForSpeech,
  sanitizeSpeechDelta,
  speakUpperSnakeIdentifiers,
  stripFillerOpeners,
} from "../src/llm/prompt";
import { anthropicTools, openaiTools, toolDefinitions } from "../src/tools/definitions";

describe("speech sanitizer and postmortem prompt", () => {
  it("speaks UPPER_SNAKE_CASE identifiers as separate words", () => {
    expect(speakUpperSnakeIdentifiers("CHECKOUT_DB_DSN")).toBe("checkout DB DSN");
    expect(sanitizeForSpeech("missing CHECKOUT_DB_DSN on boot")).toBe(
      "missing checkout DB DSN on boot",
    );
    expect(sanitizeForSpeech("missing CHECKOUT_DB_DSN")).not.toContain("CHECKOUTDBDSN");
    expect(sanitizeSpeechDelta("CHECKOUT_DB_DSN ")).toBe("checkout DB DSN ");
    expect(sanitizeSpeechDelta("_")).toBe(" ");
  });

  it("keeps streamed whitespace while preserving identifier spacing", () => {
    expect(sanitizeSpeechDelta(" 3.")).toBe(" 3.");
    expect(sanitizeSpeechDelta("0 o")).toBe("0 o");
    expect(sanitizeSpeechDelta("f 3.")).toBe("f 3.");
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

  it("strips canned filler openers and keeps the answer", async () => {
    expect(stripFillerOpeners("On it. Right, the missing setting explains the crash.")).toBe(
      "the missing setting explains the crash.",
    );
    expect(stripFillerOpeners("The short answer is coming now. Roll back to revision 32.")).toBe(
      "Roll back to revision 32.",
    );
    expect(
      stripFillerOpeners("Okay, I'll check that now. Let me pull the health, recent deploys, and error logs for checkout-api. Revision 33 is failing."),
    ).toBe("Revision 33 is failing.");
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
