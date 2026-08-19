// CI check: apps/api never calls fetch() directly (T4.1; design-spec §4:
// "The API Worker never talks to a platform directly; it always routes
// through the owning client's DO by ID"). Only the adapter/transport layer
// behind a client's Durable Object is allowed to reach a platform host.
// Same technique as no-bare-console.mjs: a regex scan over raw source text,
// not a parser — same disclosed limitation (a `fetch(` inside a comment
// still flags; false positives are the safe direction for this check).
//
// **Round-1 review fix**: the original version excluded `fetch(` whenever it
// was preceded by `.` or any word character, meant to let through
// `SELF.fetch(...)`/`stub.fetch(...)` — but nothing in real apps/api/src
// actually calls either of those (confirmed: grep finds zero `.fetch(`
// call sites outside test files, which this check never scans). That broad
// exclusion instead silently let through the exact bypasses that matter —
// `self.fetch(...)`, `globalThis.fetch(...)`, or any `x.fetch(...)` alias —
// which is precisely how a real platform call dressed up to look
// "member-style" would evade this check. Fixed by dropping that exclusion
// entirely: this check now flags **every** `fetch(` call, dotted or not,
// erring toward the same "false positives are the safe direction" the file
// header already commits to. The one remaining exclusion (declaration
// shape, below) stays, because `apps/api/src/index.ts`'s own
// `ExportedHandler.fetch(request: Request, ...)` method declaration is a
// real, permanent false positive otherwise, not a hypothetical one.
//
// Still-disclosed, unfixed limitation (same class as no-bare-console.mjs's
// comment-blindness): aliasing defeats this regardless of the exclusion
// rule — `const f = fetch; f(url)` never contains the literal substring
// `fetch(`, so no text-scanning check catches it. Fixing that would need a
// real parser, out of proportion for this check (same reasoning
// no-bare-console.mjs's own header already gives for its own blind spot).
//
// `fetch(` immediately followed by a bare identifier then `:` is excluded —
// the shape of a TS parameter's type annotation (`fetch(request: Request`)
// — because that's the Workers `ExportedHandler.fetch(request, env)` method
// *declaration* apps/api/src/index.ts must have. A real call's first
// argument is never `identifier:` (only valid inside a parameter list or an
// object literal, and an object literal argument starts with `{`, not a
// bare identifier).
//
// **Round-2 review addendum**: the dot-call form above doesn't match two
// other real JS call shapes, both now covered by their own patterns below —
// bracket notation (`self["fetch"](url)`, mirroring no-bare-console.mjs's
// own `BRACKET_CALL` for the identical `console["log"](...)` evasion) and
// `fetch` itself called through optional chaining (`fetch?.(url)`; a
// bracketed/dotted optional-chain call like `self?.["fetch"](url)` or
// `self?.fetch(url)` is already caught by the bracket/dot patterns — the
// `?.` before `[` or `.` doesn't break either match). Aliasing
// (`const f = fetch; f(url)`) remains the one disclosed, unfixed gap — see
// above — because no finite set of textual patterns can catch an arbitrary
// rebinding; that would need a real parser.
import { scanTsFiles } from "./_scan-files.mjs";

const DOT_OR_BARE_CALL = /\bfetch\s*\((?!\s*\w+\s*:)/;
const OPTIONAL_CALL = /\bfetch\s*\?\.\s*\(/;
const BRACKET_CALL = /\[\s*['"`]fetch['"`]\s*\]\s*\(/;

/** @param {string} sourceText @returns {boolean} */
export function findOutboundFetchUsage(sourceText) {
  return DOT_OR_BARE_CALL.test(sourceText) || OPTIONAL_CALL.test(sourceText) || BRACKET_CALL.test(sourceText);
}

/** @param {string[]} rootDirs @returns {string[]} */
export function scanDirs(rootDirs) {
  return scanTsFiles(rootDirs, findOutboundFetchUsage);
}
