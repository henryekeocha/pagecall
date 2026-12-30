import { describe, expect, it } from "vitest";
import {
  callerAskedToMutate,
  callerGaveWrongPin,
  isPinRequest,
  pinRepeatAllowed,
  stripPinRequests,
} from "../src/twilio/pin-speech";

describe("PIN speech guard", () => {
  it("detects a spoken PIN request", () => {
    expect(isPinRequest("Please read back the 4-digit War Room confirmation PIN.")).toBe(true);
    expect(isPinRequest("Checkout API is healthy on revision 20.")).toBe(false);
    expect(isPinRequest("I logged the confirmation in the War Room.")).toBe(false);
    expect(isPinRequest("Rollback confirmation is recorded.")).toBe(false);
  });

  it("allows another PIN request only after a mutate ask or a wrong PIN", () => {
    expect(callerAskedToMutate("Please roll back checkout-api.")).toBe(true);
    expect(callerAskedToMutate("Roll it back.")).toBe(true);
    expect(callerGaveWrongPin("The confirmation PIN is 0000", "4821")).toBe(true);
    expect(
      pinRepeatAllowed({ callerText: "What is the replica count?", expectedPin: "4821" }),
    ).toBe(false);
    expect(
      pinRepeatAllowed({ callerText: "Please scale to 4 replicas.", expectedPin: "4821" }),
    ).toBe(true);
  });

  it("strips repeated PIN request sentences and keeps the rest of the reply", () => {
    expect(
      stripPinRequests(
        "Checkout API is healthy. Please read back the confirmation PIN. I can write the postmortem next.",
      ),
    ).toBe("Checkout API is healthy. I can write the postmortem next.");
  });

  it("drops the follow-on sentence after a stripped PIN request", () => {
    expect(
      stripPinRequests(
        "Yes, the missing checkout DB DSN setting is why that pod keeps dying on startup. Please read back the 4-digit confirmation PIN. Can you read that back to me?",
      ),
    ).toBe("Yes, the missing checkout DB DSN setting is why that pod keeps dying on startup.");
  });

  it("keeps unrelated confirmation sentences", () => {
    expect(stripPinRequests("The rollback confirmation is logged. Checkout API is healthy.")).toBe(
      "The rollback confirmation is logged. Checkout API is healthy.",
    );
  });
});
