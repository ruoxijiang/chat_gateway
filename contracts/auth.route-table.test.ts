/**
 * Chat Gateway — C1.4 route→scope table completeness proof
 *
 * `auth.ts`'s `_routeTableCoversAllOperations` (a `tsc --noEmit`-only check)
 * already proves ROUTE_SCOPE_TABLE covers every `OperationId` C1.2 declares.
 * What that compile-time check can't prove is that the table's *content* —
 * registry counts, which scope gates which route, which rows are marked
 * unauthenticated-by-design — actually matches `openapi.yaml`'s own
 * `x-registry`/`security` blocks, independently re-derived here rather than
 * re-read from `auth.ts` itself (a test that only re-imports its own
 * fixture and checks it against itself proves nothing). This is a real
 * runtime test (vitest) against parsed `openapi.yaml`, not a compile check,
 * per C1.4's "Done when": "a route→required-scope table covers **every**
 * C1.2 route in all three registries."
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ROUTE_SCOPE_TABLE,
  routeScopeEntry,
  ALL_SCOPES,
  type Scope,
} from "./auth.js";

const OPENAPI_PATH = fileURLToPath(new URL("./openapi.yaml", import.meta.url));

/**
 * A minimal, dependency-free extraction of exactly the three facts this test
 * needs per operation (`x-registry`, `security`'s first scheme+scopes,
 * method+path) — NOT a general YAML parser. `openapi.yaml` has no `yaml`
 * package in `contracts/package.json`'s devDependencies (only
 * `@redocly/cli`/`openapi-typescript`, both CLIs, not importable parsers),
 * and adding one is out of scope for a route-table cross-check; every other
 * Phase 1 contract test that needs `openapi.yaml`'s content
 * (`openapi.type-check.ts`) goes through the *generated* `openapi-types.ts`
 * instead. This test deliberately reads the YAML source directly instead,
 * specifically because it must NOT depend on `openapi-types.ts` (which is
 * itself generated FROM `openapi.yaml` and carries no `x-registry`/
 * `security` extension data at all — see `openapi.type-check.ts`'s own
 * comment: "an extension, so it is not in the generated types") — so a
 * regex/line-scan over the source is the only way to independently verify
 * against the actual authority, not a stylistic choice.
 */
interface ParsedOperation {
  path: string;
  method: "GET" | "POST" | "DELETE";
  operationId: string;
  registry: "public" | "auth" | "streaming";
  /** First security requirement's scheme name ("oauth2" | "sessionCookie"),
   *  or "none" for `security: []`. Only the FIRST requirement — sufficient
   *  for every current C1.2 operation, all of which declare either exactly
   *  one requirement or (streamPairingEvents only) two alternatives, and
   *  this test checks that second-alternative case by name below. */
  securitySchemes: string[];
  scopes: string[];
}

function parseOpenApiOperations(source: string): ParsedOperation[] {
  const lines = source.split("\n");
  const operations: ParsedOperation[] = [];

  let currentPath: string | null = null;
  let currentMethod: ParsedOperation["method"] | null = null;
  let currentOperationId: string | null = null;
  let currentRegistry: ParsedOperation["registry"] | null = null;
  let currentSchemes: string[] = [];
  let currentScopes: string[] = [];
  let inPathsSection = false;
  let inSecurityBlock = false;

  const flush = () => {
    if (currentPath && currentMethod && currentOperationId && currentRegistry) {
      operations.push({
        path: currentPath,
        method: currentMethod,
        operationId: currentOperationId,
        registry: currentRegistry,
        securitySchemes: currentSchemes,
        scopes: currentScopes,
      });
    }
    currentMethod = null;
    currentOperationId = null;
    currentRegistry = null;
    currentSchemes = [];
    currentScopes = [];
    inSecurityBlock = false;
  };

  for (const rawLine of lines) {
    if (/^paths:\s*$/.test(rawLine)) {
      inPathsSection = true;
      continue;
    }
    if (/^components:\s*$/.test(rawLine)) {
      // End of the paths section — flush whatever operation was in flight.
      flush();
      inPathsSection = false;
      break;
    }
    if (!inPathsSection) continue;

    // A top-level path key, e.g. "  /v1/clients:" (2-space indent, no
    // further indent, ends with a colon, starts with '/').
    const pathMatch = rawLine.match(/^  (\/\S*):\s*$/);
    if (pathMatch) {
      flush();
      currentPath = pathMatch[1]!;
      continue;
    }

    // A method key at 4-space indent, e.g. get/post/put/delete.
    const methodMatch = rawLine.match(/^    (get|post|put|delete):\s*$/);
    if (methodMatch) {
      flush();
      currentMethod = methodMatch[1]!.toUpperCase() as ParsedOperation["method"];
      continue;
    }

    if (!currentMethod) continue; // only care about lines inside an operation

    const registryMatch = rawLine.match(/^\s*x-registry:\s*(public|auth|streaming)\s*$/);
    if (registryMatch) {
      currentRegistry = registryMatch[1] as ParsedOperation["registry"];
      continue;
    }

    const opIdMatch = rawLine.match(/^\s*operationId:\s*(\S+)\s*$/);
    if (opIdMatch) {
      currentOperationId = opIdMatch[1]!;
      continue;
    }

    if (/^\s*security:\s*\[\]\s*$/.test(rawLine)) {
      currentSchemes.push("none");
      continue;
    }
    if (/^\s*security:\s*$/.test(rawLine)) {
      inSecurityBlock = true;
      continue;
    }
    if (inSecurityBlock) {
      const oauth2Match = rawLine.match(/^\s*-\s*oauth2:\s*\[(.*)\]\s*$/);
      if (oauth2Match) {
        currentSchemes.push("oauth2");
        const inner = oauth2Match[1]!.trim();
        if (inner.length > 0) {
          currentScopes.push(...inner.split(",").map((s) => s.trim()));
        }
        continue;
      }
      const sessionMatch = rawLine.match(/^\s*-\s*sessionCookie:\s*\[\]\s*$/);
      if (sessionMatch) {
        currentSchemes.push("sessionCookie");
        continue;
      }
      // Any other line at this point (a "responses:" key, a blank line,
      // etc.) ends the security block for this operation.
      if (!/^\s*-\s/.test(rawLine)) {
        inSecurityBlock = false;
      }
    }
  }
  flush();
  return operations;
}

const openApiSource = readFileSync(OPENAPI_PATH, "utf8");
const parsedOperations = parseOpenApiOperations(openApiSource);

describe("C1.4 ROUTE_SCOPE_TABLE — independently re-derived from openapi.yaml", () => {
  it("the hand-scanned parse actually found all 29 operations (sanity check on the scanner itself)", () => {
    expect(parsedOperations).toHaveLength(29);
  });

  it("every operation openapi.yaml declares appears in ROUTE_SCOPE_TABLE with matching registry, method, and path", () => {
    for (const op of parsedOperations) {
      const entry = routeScopeEntry(op.operationId as any);
      expect(entry, `missing ROUTE_SCOPE_TABLE row for ${op.operationId}`).toBeDefined();
      expect(entry.registry).toBe(op.registry);
      expect(entry.method).toBe(op.method);
      expect(entry.path).toBe(op.path);
    }
  });

  it("ROUTE_SCOPE_TABLE has no extra rows beyond what openapi.yaml declares", () => {
    const parsedIds = new Set(parsedOperations.map((o) => o.operationId));
    for (const entry of ROUTE_SCOPE_TABLE) {
      expect(parsedIds.has(entry.operationId), `extra row: ${entry.operationId}`).toBe(true);
    }
    expect(ROUTE_SCOPE_TABLE).toHaveLength(parsedOperations.length);
  });

  it("public-registry rows' scopes match openapi.yaml's oauth2 security requirement exactly", () => {
    const publicOps = parsedOperations.filter((o) => o.registry === "public");
    expect(publicOps).toHaveLength(19);
    for (const op of publicOps) {
      const entry = routeScopeEntry(op.operationId as any);
      expect(entry.auth).toBe(["putMediaUpload", "consumeAttachmentDownload"].includes(op.operationId) ? "unauthenticated" : "oauth2");
      expect([...entry.scopes]).toEqual(op.scopes);
    }
  });

  it("auth-registry rows are unauthenticated or session-cookie gated — never oauth2 (design-spec §7's two-layer separation)", () => {
    const authOps = parsedOperations.filter((o) => o.registry === "auth");
    expect(authOps).toHaveLength(9);
    for (const op of authOps) {
      const entry = routeScopeEntry(op.operationId as any);
      expect(["unauthenticated", "session"]).toContain(entry.auth);
      expect(entry.scopes).toHaveLength(0);
      if (entry.auth === "unauthenticated") {
        expect(op.securitySchemes).toEqual(["none"]);
      } else {
        expect(op.securitySchemes).toContain("sessionCookie");
      }
    }
  });

  it("streamPairingEvents accepts either oauth2 (clients:read) or the session cookie, per its DEVIATION note", () => {
    const streamingOps = parsedOperations.filter((o) => o.registry === "streaming");
    expect(streamingOps).toHaveLength(1);
    const op = streamingOps[0]!;
    expect(op.operationId).toBe("streamPairingEvents");
    expect(op.securitySchemes).toEqual(["oauth2", "sessionCookie"]);
    expect(op.scopes).toEqual(["clients:read"]);

    const entry = routeScopeEntry("streamPairingEvents");
    expect(entry.auth).toBe("oauth2-or-session");
    expect([...entry.scopes]).toEqual(["clients:read"]);
  });

  it("no scope appears in ROUTE_SCOPE_TABLE that isn't one of the seven ALL_SCOPES members", () => {
    const allScopeSet = new Set<Scope>(ALL_SCOPES);
    for (const entry of ROUTE_SCOPE_TABLE) {
      for (const scope of entry.scopes) {
        expect(allScopeSet.has(scope)).toBe(true);
      }
    }
  });

  it("design-spec §7's explicit gating examples hold: messages:read cannot send, clients:manage (not clients:read) gates the three mutating client-lifecycle routes", () => {
    expect(routeScopeEntry("sendMessage").scopes).not.toContain("messages:read");
    expect(routeScopeEntry("sendMessage").scopes).toEqual(["messages:send"]);

    for (const op of ["createClient", "deleteClient", "submitVerifyCode"] as const) {
      expect(routeScopeEntry(op).scopes).toEqual(["clients:manage"]);
      expect(routeScopeEntry(op).scopes).not.toContain("clients:read");
    }
  });

  it("admin:content and admin:metadata are never interchangeable (§7: 'a routine admin session never holds standing access to everyone's private messages by default')", () => {
    expect(routeScopeEntry("adminListUsers").scopes).toEqual(["admin:metadata"]);
    expect(routeScopeEntry("adminListUserClients").scopes).toEqual(["admin:metadata"]);
    expect(routeScopeEntry("adminListUserConversations").scopes).toEqual(["admin:content"]);
    expect(routeScopeEntry("adminListUserMessages").scopes).toEqual(["admin:content"]);
  });
});
