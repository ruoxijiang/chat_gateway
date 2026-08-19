// CI check: apps/api never calls fetch() directly (T4.1; design-spec §4:
// "The API Worker never talks to a platform directly; it always routes
// through the owning client's DO by ID"). Only the adapter/transport layer
// behind a client's Durable Object is allowed to reach a platform host.
// Same technique as no-bare-console.mjs: a regex scan over raw source text,
// not a parser — same disclosed limitation (a `fetch(` inside a comment
// still flags; false positives are the safe direction for this check).
//
// Two exclusions, both needed because "declares a method named fetch" and
// "calls a function named fetch" are textually identical at the call site
// and only distinguishable by what comes immediately around them:
//   1. `fetch(` immediately preceded by `.` or a word character (a negative
//      lookbehind, not just `\b` — `\b` alone treats "." as a boundary too)
//      — excludes `SELF.fetch(...)` (the vitest-pool-workers test helper)
//      and any Durable Object stub's own `stub.fetch(...)` RPC-style call,
//      neither of which is an outbound network call to a platform host.
//   2. `fetch(` immediately followed by a bare identifier then `:` — the
//      shape of a TS parameter's type annotation (`fetch(request: Request`)
//      — excludes the Workers `ExportedHandler.fetch(request, env)` method
//      *declaration* apps/api/src/index.ts itself must have. A real call's
//      first argument is never `identifier:` (that's only valid syntax
//      inside a parameter list or an object literal, and an object literal
//      argument starts with `{`, not a bare identifier).
import { scanTsFiles } from "./_scan-files.mjs";

const FETCH_CALL = /(?<![.\w])fetch\s*\((?!\s*\w+\s*:)/;

/** @param {string} sourceText @returns {boolean} */
export function findOutboundFetchUsage(sourceText) {
  return FETCH_CALL.test(sourceText);
}

/** @param {string[]} rootDirs @returns {string[]} */
export function scanDirs(rootDirs) {
  return scanTsFiles(rootDirs, findOutboundFetchUsage);
}
