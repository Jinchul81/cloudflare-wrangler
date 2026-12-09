import { describe, it, expect } from "vitest";
import { decideRevision } from "../src/durable-objects/tenant-quota";
import fixture from "./fixtures/media-policy-revision-vectors.json";

describe("policy revision fixture (contract §6.2.1)", () => {
  it("fixture structure has 7 cases", () => {
    expect(fixture.cases.length).toBe(7);
  });
  for (const c of fixture.cases) {
    it(c.name, () => {
      const applied = c.current
        ? { platformPolicyRevision: (c.current as number[])[0], tenantPolicyVersion: (c.current as number[])[1], effectivePolicyHash: c.currentHash as string }
        : null;
      const decision = decideRevision(
        { platformPolicyRevision: (c.incoming as number[])[0], tenantPolicyVersion: (c.incoming as number[])[1], effectivePolicyHash: (c.incomingHash as string) },
        applied,
      );
      expect(decision).toBe(c.expected);
    });
  }
});
