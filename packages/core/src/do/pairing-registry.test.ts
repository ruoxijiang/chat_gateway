import { describe, expect, it } from "vitest";
import type { PairingSession } from "@chat-gateway/contracts/adapter";
import { InMemoryPairingRegistry } from "./pairing-registry.js";

function fakeSession(id: string): PairingSession {
  return {
    id,
    events: (async function* () {})(),
    submitVerifyCode: () => Promise.resolve(),
    abort: () => Promise.resolve(),
  };
}

describe("InMemoryPairingRegistry", () => {
  it("returns undefined for a handle that was never set", () => {
    const registry = new InMemoryPairingRegistry();
    expect(registry.get("unknown")).toBeUndefined();
  });

  it("get() returns exactly the session set() stored under a handle", () => {
    const registry = new InMemoryPairingRegistry();
    const session = fakeSession("s1");
    registry.set("handle-1", session);
    expect(registry.get("handle-1")).toBe(session);
  });

  it("delete() removes the session — a subsequent get() is undefined", () => {
    const registry = new InMemoryPairingRegistry();
    registry.set("handle-1", fakeSession("s1"));
    registry.delete("handle-1");
    expect(registry.get("handle-1")).toBeUndefined();
  });

  it("handles are independent — deleting one does not affect another", () => {
    const registry = new InMemoryPairingRegistry();
    const a = fakeSession("a");
    const b = fakeSession("b");
    registry.set("handle-a", a);
    registry.set("handle-b", b);
    registry.delete("handle-a");
    expect(registry.get("handle-a")).toBeUndefined();
    expect(registry.get("handle-b")).toBe(b);
  });
});
