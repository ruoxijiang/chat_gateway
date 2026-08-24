import { describe, expect, it } from "vitest";
import { isGrantProps, resolveTestToken } from "../src/request-auth.js";

const TEST_SECRET = "unit-test-secret";
const payload = btoa(JSON.stringify({ userId: "test-user", clientIds: ["test-client"], scopes: ["clients:read"] }))
  .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

describe("test credential isolation", () => {
  it("recognizes a migration-era epoch-1 grant only as the legacy shape", () => {
    expect(isGrantProps({ userId: "user", grantId: "grant", oauthClientId: "app", clientIds: ["client"] })).toBe(true);
    expect(isGrantProps({ userId: "user", grantId: "grant", oauthClientId: "app", sessionVersion: 2, clientIds: ["client"] })).toBe(true);
    expect(isGrantProps({ userId: "user", grantId: "grant", oauthClientId: "app", sessionVersion: 0, clientIds: ["client"] })).toBe(false);
  });

  it("rejects fixture credentials unless both isolated test bindings are present", () => {
    const token = `test.${TEST_SECRET}.${payload}`;
    expect(resolveTestToken(token, {} as Env)).toBeNull();
    expect(resolveTestToken(token, { TEST_AUTH_MODE: "1" } as unknown as Env)).toBeNull();
    expect(resolveTestToken(`test.wrong.${payload}`, {
      TEST_AUTH_MODE: "1", TEST_AUTH_SECRET: TEST_SECRET,
    } as unknown as Env)).toBeNull();
  });

  it("accepts only a structured test credential with the configured secret", () => {
    expect(resolveTestToken(`test.${TEST_SECRET}.${payload}`, {
      TEST_AUTH_MODE: "1", TEST_AUTH_SECRET: TEST_SECRET,
    } as unknown as Env)).toEqual({
      props: { userId: "test-user", clientIds: ["test-client"], scopes: ["clients:read"], testOnly: true },
    });
  });
});
