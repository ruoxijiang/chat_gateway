import { ALL_SCOPES, ROUTE_SCOPE_TABLE, type Scope } from "@chat-gateway/contracts/auth";
import { describe, expect, it } from "vitest";
import { authorizeOperation, grantIncludesClient } from "./authorization.js";

describe("T7.4 generated C1.4 scope matrix", () => {
  const allScopes = [...ALL_SCOPES] as Scope[];

  it.each(ROUTE_SCOPE_TABLE.filter((entry) => entry.auth === "oauth2"))(
    "$operationId accepts its complete declared scope set and rejects each missing scope",
    (entry) => {
      expect(authorizeOperation({ scopes: entry.scopes }, entry.operationId)).toEqual({ ok: true });
      for (const missing of entry.scopes) {
        const result = authorizeOperation({ scopes: allScopes.filter((scope) => scope !== missing) }, entry.operationId);
        expect(result).toEqual({ ok: false, code: "insufficient_scope", missing: [missing] });
      }
    },
  );

  it("messages:read never authorizes sending", () => {
    expect(authorizeOperation({ scopes: ["messages:read"] }, "sendMessage")).toEqual({
      ok: false,
      code: "insufficient_scope",
      missing: ["messages:send"],
    });
  });

  it("admin:metadata never authorizes message-body reads", () => {
    expect(authorizeOperation({ scopes: ["admin:metadata"] }, "adminListUserMessages")).toEqual({
      ok: false,
      code: "insufficient_scope",
      missing: ["admin:content"],
    });
  });

  it("never extends a grant to a client added after issuance", () => {
    expect(grantIncludesClient({ clientIds: ["observed-at-consent"] }, "observed-at-consent")).toBe(true);
    expect(grantIncludesClient({ clientIds: ["observed-at-consent"] }, "added-later")).toBe(false);
  });
});
