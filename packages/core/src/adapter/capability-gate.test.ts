import { describe, expect, it } from "vitest";
import {
  assertCapability,
  checkCapability,
  CapabilityUnsupportedError,
  type AdapterCapabilities,
} from "./capability-gate.js";

const WECHAT_CAPS: AdapterCapabilities = { roster: false, history: false, typing: true };
const ALL_TRUE: AdapterCapabilities = { roster: true, history: true, typing: true };

describe("checkCapability", () => {
  it("returns null (never an empty-success-shaped error) when the flag is true", () => {
    expect(checkCapability(ALL_TRUE, "typing")).toBeNull();
    expect(checkCapability(WECHAT_CAPS, "typing")).toBeNull();
  });

  it("returns the C1.4 501 capability_unsupported error when the flag is false", () => {
    const result = checkCapability(WECHAT_CAPS, "roster");
    expect(result).not.toBeNull();
    expect(result?.status).toBe(501);
    expect(result?.body.error.code).toBe("capability_unsupported");
    expect(result?.body.error.details).toEqual({ capability: "roster" });
  });

  it.each(["roster", "history", "typing"] as const)(
    "gates %s independently of the other two flags",
    (capability) => {
      const capabilities: AdapterCapabilities = { roster: true, history: true, typing: true };
      capabilities[capability] = false;
      const result = checkCapability(capabilities, capability);
      expect(result?.status).toBe(501);
      const others = (["roster", "history", "typing"] as const).filter((c) => c !== capability);
      for (const other of others) {
        expect(checkCapability(capabilities, other)).toBeNull();
      }
    },
  );
});

describe("assertCapability", () => {
  it("does not throw when the flag is true", () => {
    expect(() => assertCapability(ALL_TRUE, "history")).not.toThrow();
  });

  it("throws CapabilityUnsupportedError carrying the built 501 when the flag is false", () => {
    expect.assertions(3);
    try {
      assertCapability(WECHAT_CAPS, "history");
    } catch (err) {
      expect(err).toBeInstanceOf(CapabilityUnsupportedError);
      const capErr = err as CapabilityUnsupportedError;
      expect(capErr.apiError.status).toBe(501);
      expect(capErr.apiError.body.error.code).toBe("capability_unsupported");
    }
  });
});
