import { describe, expect, it } from "vitest";
import { formatCallerContext } from "../src/memory/format";
import { MemoryCallerStore } from "../src/memory/store";

describe("caller memory across callbacks", () => {
  it("returns prior incident context when the same number calls back", () => {
    const store = new MemoryCallerStore();
    const phone = "+15555550199";

    expect(formatCallerContext(store.get(phone))).toBe("");

    store.record(phone, {
      incidentId: "INC-20261222-AAA111",
      startedAt: Date.now() - 60_000,
      endedAt: Date.now() - 10_000,
      service: "checkout-api",
      summary: "checkout-api recovered after rollback",
      outcome: "recovered",
    });

    const profile = store.get(phone);
    const context = formatCallerContext(profile);
    expect(profile.lastIncidentId).toBe("INC-20261222-AAA111");
    expect(profile.lastService).toBe("checkout-api");
    expect(context).toContain("checkout-api");
    expect(context).toContain("INC-20261222-AAA111");
    expect(context).toMatch(/calling|contacted|Previous outcome/i);
  });

  it("keeps caller histories isolated per phone number", () => {
    const store = new MemoryCallerStore();
    store.record("+15555550100", {
      incidentId: "INC-A",
      startedAt: 1,
      endedAt: 2,
      service: "checkout-api",
      summary: "first caller",
      outcome: "recovered",
    });
    expect(store.get("+15555550111").history).toHaveLength(0);
    expect(store.get("+15555550100").history).toHaveLength(1);
  });
});
