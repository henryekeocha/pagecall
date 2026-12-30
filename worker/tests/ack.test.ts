import { describe, expect, it } from "vitest";
import {
  acknowledgementFor,
  holdingLine,
  callerAskedForHuman,
  isAmbiguousHandoff,
  isClosingRemark,
  shouldAcknowledge,
} from "../src/twilio/ack";

describe("conversation acknowledgements and handoff intent", () => {
  it("treats thank-you closings as goodbyes", () => {
    expect(isClosingRemark("Thank you. Alright. Thank you.")).toBe(true);
    expect(isClosingRemark("What's the status?")).toBe(false);
  });

  it("accepts natural handoff phrasing and yes after an offer", () => {
    expect(callerAskedForHuman("get someone on this")).toBe(true);
    expect(callerAskedForHuman("transfer me")).toBe(true);
    expect(callerAskedForHuman("page the on-call")).toBe(true);
    expect(callerAskedForHuman("hand it to the team")).toBe(true);
    expect(callerAskedForHuman("yes", "Do you want me to hand this off to the on-call engineer?")).toBe(true);
    expect(callerAskedForHuman("yes", "Checkout API is healthy.")).toBe(false);
  });

  it("treats vague follow-ups as ambiguous", () => {
    expect(isAmbiguousHandoff("we'll follow-up later")).toBe(true);
    expect(callerAskedForHuman("we'll follow-up later")).toBe(false);
  });

  it("acknowledges only when a slower action is needed", () => {
    expect(shouldAcknowledge("Thank you.", [{ id: "1", name: "get_cluster_health", arguments: {} }])).toBe(false);
    expect(shouldAcknowledge("check health", [{ id: "1", name: "get_cluster_health", arguments: {} }])).toBe(true);
    expect(shouldAcknowledge("hand it to the team", [{ id: "1", name: "escalate_to_human", arguments: {} }])).toBe(false);
    expect(acknowledgementFor("check health", [{ id: "1", name: "get_cluster_health", arguments: {} }], 0)).toBeTruthy();
    expect(acknowledgementFor("check health", [{ id: "1", name: "get_cluster_health", arguments: {} }], 1)).not.toBe(
      acknowledgementFor("check health", [{ id: "1", name: "get_cluster_health", arguments: {} }], 0),
    );
  });

  it("does not acknowledge cut-to-the-chase with a logs line", () => {
    const ack = acknowledgementFor(
      "Cut to the chase.",
      [{ id: "1", name: "read_error_logs", arguments: {} }],
      0,
    );
    expect(ack).toBeNull();
  });

  it("does not treat a postmortem request as a logs check", () => {
    expect(holdingLine("Please log the postmortem.")).toBeNull();
    expect(
      acknowledgementFor("Please log the postmortem.", [{ id: "1", name: "read_error_logs", arguments: {} }], 0),
    ).toBeNull();
    expect(holdingLine("Roll it back.")).toBeNull();
    expect(holdingLine("Yeah, that makes sense.")).toBeNull();
    expect(holdingLine("Wait, cut to the chase. What should we do?")).toBeNull();
    expect(holdingLine("What is the status?")).not.toMatch(/I'll check the service/);
    expect(holdingLine("Check the logs.")).not.toMatch(/I'll check the logs/);
    expect(holdingLine("The confirmation PIN is 4821.")).toBeTruthy();
  });
});
