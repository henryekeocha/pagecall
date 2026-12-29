import { describe, expect, it } from "vitest";
import { formatArgs, toolLabel, toolOutcome } from "./audit";

describe("War Room audit labels", () => {
  it("explains each tool in plain language", () => {
    expect(toolLabel("get_cluster_health")).toBe("Checked cluster health");
    expect(toolLabel("log_postmortem")).toBe("Logged the postmortem");
    expect(toolLabel("escalate_to_human")).toBe("Recorded a War Room handoff");
  });

  it("marks mutating PIN failures as blocked", () => {
    expect(toolOutcome(false, "rollback_deployment")).toBe("Blocked");
    expect(toolOutcome(true, "get_cluster_health")).toBe("Succeeded");
  });

  it("formats redacted tool inputs", () => {
    expect(formatArgs({ deployment: "checkout-api", pin: "****" })).toContain("pin: ****");
    expect(formatArgs({})).toBe("");
  });
});
