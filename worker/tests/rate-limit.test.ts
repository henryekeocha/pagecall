import { describe, expect, it } from "vitest";
import { callDurationExceeded, evaluateRateLimit } from "../src/security/rate-limit";
import { isAllowlisted, normalizePhone } from "../src/security/phone";
import { computeTwilioSignature, validateTwilioSignature } from "../src/twilio/signature";

describe("rate limits and call duration caps", () => {
  it("allows requests under the hourly cap and blocks the next one", () => {
    const now = 1_000_000;
    const windowMs = 60 * 60 * 1000;
    const under = evaluateRateLimit([now - 1000, now - 2000], now, 3, windowMs);
    expect(under.allowed).toBe(true);
    const blocked = evaluateRateLimit([now - 1000, now - 2000, now - 3000], now, 3, windowMs);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
  });

  it("enforces MAX_CALL_DURATION_SEC", () => {
    const started = 10_000;
    expect(callDurationExceeded(started, started + 299_000, 300)).toBe(false);
    expect(callDurationExceeded(started, started + 300_000, 300)).toBe(true);
  });

  it("normalizes phone numbers and honors an allowlist", () => {
    expect(normalizePhone("(555) 555-0100")).toBe("+15555550100");
    expect(isAllowlisted("+15555550100", ["+15555550100"])).toBe(true);
    expect(isAllowlisted("+15555550199", ["+15555550100"])).toBe(false);
    expect(isAllowlisted("+15555550199", [])).toBe(true);
  });

  it("validates Twilio request signatures", async () => {
    const authToken = "test-auth-token";
    const url = "https://commander.example/twilio/inbound";
    const params = { CallSid: "CA123", From: "+15555550100" };
    const signature = await computeTwilioSignature(authToken, url, params);
    expect(
      await validateTwilioSignature({ authToken, signature, url, params }),
    ).toBe(true);
    expect(
      await validateTwilioSignature({ authToken, signature: "nope", url, params }),
    ).toBe(false);
  });
});
