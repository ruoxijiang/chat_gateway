import { describe, expect, it } from "vitest";
import { currentKeyIdFromWorkerSecrets, keyRingFromWorkerSecrets } from "./key-ring.js";

describe("keyRingFromWorkerSecrets", () => {
  it("supports a versioned ring while retaining legacy v1 configuration", () => {
    expect(keyRingFromWorkerSecrets({ MASTER_KEY: "legacy-material" })).toEqual({ v1: "legacy-material" });
    expect(keyRingFromWorkerSecrets({
      MASTER_KEY_RING_JSON: JSON.stringify({ v1: "old-material", v2: "new-material" }),
    })).toEqual({ v1: "old-material", v2: "new-material" });
  });

  it("rejects malformed or empty versioned key-ring secrets", () => {
    expect(() => keyRingFromWorkerSecrets({ MASTER_KEY_RING_JSON: "not-json" })).toThrow(/valid JSON object/);
    expect(() => keyRingFromWorkerSecrets({ MASTER_KEY_RING_JSON: "[]" })).toThrow(/valid JSON object/);
    expect(() => keyRingFromWorkerSecrets({ MASTER_KEY_RING_JSON: JSON.stringify({ v2: "" }) })).toThrow(/non-empty/);
    expect(() => keyRingFromWorkerSecrets({})).toThrow(/MASTER_KEY_RING_JSON or MASTER_KEY/);
  });

  it("uses only a configured current key for new encryptions", () => {
    const secrets = { MASTER_KEY_RING_JSON: JSON.stringify({ v1: "old", v2: "new" }), MASTER_KEY_CURRENT_ID: "v2" };
    expect(currentKeyIdFromWorkerSecrets(secrets)).toBe("v2");
    expect(() => currentKeyIdFromWorkerSecrets({ ...secrets, MASTER_KEY_CURRENT_ID: "v3" })).toThrow(/not present/);
  });
});
