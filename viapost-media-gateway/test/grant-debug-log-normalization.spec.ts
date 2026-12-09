// Slice 171 — emitGrantRenewalDebugLog defense-in-depth normalization
// (Slice 165 Q3, architect-approved).
//
// The helper must coerce empty-string tenantRef/providerId to
// undefined inside the helper itself, so a future caller passing ""
// cannot leak `tenantRef: ""` / `providerId: ""` into Workers Logs.
// Non-empty values pass through verbatim; enabled=false contract
// (returns false, no emit) is unchanged. Event name forcing and the
// return contract are unchanged.
import { afterEach, describe, expect, it, vi } from "vitest";
import { emitGrantRenewalDebugLog } from "../src/observability/grant-debug-log";

afterEach(() => {
  vi.restoreAllMocks();
});

function captureLog() {
  return vi.spyOn(console, "log").mockImplementation(() => undefined);
}

describe("Slice 171 emitGrantRenewalDebugLog tenantRef/providerId normalization", () => {
  it('(a) tenantRef:"" -> emitted event has NO tenantRef property', () => {
    const spy = captureLog();
    const emitted = emitGrantRenewalDebugLog(true, {
      status: 200,
      outcome: "GRANT_DEBUG_RENEWAL",
      tenantRef: "",
    });
    expect(emitted).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.event).toBe("media.grant.debug_renewal");
    expect(payload).not.toHaveProperty("tenantRef");
  });

  it('(b) tenantRef:"t-1" -> passes through verbatim', () => {
    const spy = captureLog();
    const emitted = emitGrantRenewalDebugLog(true, {
      status: 200,
      outcome: "GRANT_DEBUG_RENEWAL",
      tenantRef: "t-1",
    });
    expect(emitted).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.event).toBe("media.grant.debug_renewal");
    expect(payload.tenantRef).toBe("t-1");
  });

  it("(c) enabled=false -> returns false, no emit", () => {
    const spy = captureLog();
    expect(
      emitGrantRenewalDebugLog(false, {
        status: 200,
        outcome: "GRANT_DEBUG_RENEWAL",
        tenantRef: "t-1",
        providerId: "p-1",
      }),
    ).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('(d) providerId:"" -> emitted event has NO providerId property', () => {
    const spy = captureLog();
    const emitted = emitGrantRenewalDebugLog(true, {
      status: 200,
      outcome: "GRANT_DEBUG_RENEWAL",
      providerId: "",
    });
    expect(emitted).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.event).toBe("media.grant.debug_renewal");
    expect(payload).not.toHaveProperty("providerId");
  });

  it('(e) providerId:"p-1" -> passes through verbatim', () => {
    const spy = captureLog();
    const emitted = emitGrantRenewalDebugLog(true, {
      status: 200,
      outcome: "GRANT_DEBUG_RENEWAL",
      providerId: "p-1",
    });
    expect(emitted).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.event).toBe("media.grant.debug_renewal");
    expect(payload.providerId).toBe("p-1");
  });
});
