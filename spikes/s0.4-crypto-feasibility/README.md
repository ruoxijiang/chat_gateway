# S0.4 — Crypto + media buffering feasibility (spike)

**Status: DONE.** Native `node:crypto` works in `workerd` for both primitives
this adapter needs. No fallback is required for phase 1.

This is throwaway spike code for task `S0.4` in `docs/implementation-plan.md`.
It is excluded from any production build — nothing outside `spikes/s0.4-crypto-feasibility/`
was touched, and nothing in this directory should be imported by production code.

Reference implementation reproduced against: `github.com/Tencent/openclaw-weixin`
@ `cef0bfc3` (2026-06-25), specifically `src/cdn/aes-ecb.ts`, `src/cdn/upload.ts`,
`src/cdn/cdn-upload.ts`.

## How to run this yourself

Requires Node ≥ 18 (the repo's default Node, v12.22.1 via the pinned nvm
version, is too old for current `wrangler`/`vitest`; a newer Node was used
just to run this spike — see "Environment note" below).

```bash
cd spikes/s0.4-crypto-feasibility
npm install
npm test                              # all tests, runs inside real workerd
npx vitest run test/memory-cpu.bench.test.ts --reporter=verbose  # bench w/ timings printed
node scripts/gen-golden-vectors.mjs fixtures/golden-vectors.json  # regenerate the fixture (Node, not workerd)
```

All correctness tests run **inside actual `workerd`** via
`@cloudflare/vitest-pool-workers`, not plain Node — guarded by a committed
runtime sanity check (`navigator.userAgent === "Cloudflare-Workers"`,
`test/native-feasibility.test.ts`'s "runtime sanity" block) rather than just
an ad hoc check during development, so a future pool-config regression that
silently fell back to a Node runner would fail loudly. `wrangler dev --local`
was also used directly as a second, independent confirmation (see
"Cross-checked outside vitest" below).

## 1. Feasibility finding: native works, no fallback needed

Both primitives the reference client uses are confirmed working, byte-exact,
inside `workerd`:

- `createHash("md5")` — passes RFC 1321 known-answer vectors (`""`, `"abc"`,
  `"abcdefghijklmnopqrstuvwxyz"`).
- `createCipheriv("aes-128-ecb", key, iv)` — passes the FIPS-197 AES-128 ECB
  known-answer test vector, round-trips encrypt→decrypt, and produces
  ciphertext of the exact size PKCS#7 padding predicts across boundary
  cases (0, 1, 15, 16, 17, 31, 32, 1000, 65536 bytes).

See `test/native-feasibility.test.ts`.

### Platform quirk found (not in the reference client, but real)

The reference client calls `createCipheriv("aes-128-ecb", key, null)` — real
Node.js accepts `null` for a cipher that doesn't use an IV. **`workerd`'s
`node:crypto` does not**: it throws
`TypeError: The "iv" argument must be of type string or an instance of Buffer...`
on `null`. The fix is trivial — pass `Buffer.alloc(0)` (an empty buffer)
instead of `null`; behavior and output are then identical to real Node
(verified against the NIST vector both ways). `src/aes-ecb.ts` uses
`Buffer.alloc(0)`. The `null`-throws behavior itself is a committed
regression-guard test, not just an observation:
`test/native-feasibility.test.ts`'s
`"createCipheriv('aes-128-ecb', key, null) throws in workerd"` case.

**This is a one-line divergence for whoever writes T5.4/T5.5**: don't
copy-paste the reference client's `null` verbatim into the Worker adapter —
it will throw at runtime in `workerd` even though it's valid in the Node.js
environment the reference client actually ships in.

## 2. Fallback evaluated and verified (not needed, kept for insurance)

Per the task's instruction to verify the CBC-with-zero-IV-is-ECB claim with
a real test rather than assert it: `src/ecb-fallback.ts` implements AES-128-ECB
encrypt **and** decrypt synthesized from `SubtleCrypto`'s `AES-CBC`, tested in
`test/ecb-fallback.test.ts` against:

- the same NIST AES-128 ECB KAT used for the native path,
- byte-for-byte agreement with `node:crypto`'s output on a 1000-byte payload,
- its own encrypt→decrypt round-trip,
- byte-for-byte agreement with `node:crypto`'s **decrypt** on ciphertext it
  didn't produce itself.

All four pass. Two non-obvious implementation details, documented in the
source because they're easy to get subtly wrong:

- **Encrypt**: `SubtleCrypto` has no ECB mode, but CBC's ciphertext for block
  0 depends only on `E(block XOR IV)` — never on later blocks. So
  CBC-encrypting each 16-byte block independently under a **zero IV, reset
  per block** (not chained) reproduces ECB exactly. `SubtleCrypto`'s AES-CBC
  always PKCS#7-pads *its own* input too, so a bare 16-byte block becomes 32
  bytes of output; only the first 16 are kept.
- **Decrypt** is the harder direction: `SubtleCrypto`'s AES-CBC decrypt always
  validates+strips PKCS#7 padding on the *last* block of whatever it
  decrypts, so naively decrypting one ciphertext block alone almost always
  throws (its output isn't valid padding). The fix: craft a second
  "ciphertext" block `X = E([0x10]*16 XOR cBlock)` — using the already-proven
  encrypt primitive — and decrypt `[cBlock, X]` together with a zero IV. The
  second output block is then guaranteed to be exactly `[0x10]*16` (a valid
  full padding block, algebraically forced by the construction), which
  `SubtleCrypto` strips, leaving exactly the first (real) decrypted block.
  This isn't a trick that happens to work on the test vectors — it's forced
  by the CBC decrypt formula, so it holds for any block.

**Not adopted for production** because native `node:crypto` already works and
is simpler, faster (no per-block `await crypto.subtle.*` round trip), and
matches what the reference client itself does. Kept as a tested fallback in
case a future `workerd` release ever regresses AES-ECB support.

No pure-JS MD5 fallback was written: it wasn't needed (native MD5 works), and
per `CLAUDE.md` §7, vendoring a third-party MD5 implementation requires the
user's explicit install approval — not worth doing speculatively for a path
that isn't blocked.

## 3. Padding convention + golden vectors

**Padding**: PKCS#7, applied automatically by `createCipheriv`'s default
`autoPadding: true` — this is what the reference client relies on implicitly
(it never calls `setAutoPadding(false)`). PKCS#7 always adds between 1 and 16
padding bytes, **never zero**, even when the plaintext is already a multiple
of 16 — confirmed both by the reference's own
`aesEcbPaddedSize = Math.ceil((n + 1) / 16) * 16` formula and by this spike's
own tests across boundary sizes.

**Key**: AES-128, i.e. exactly 16 raw bytes (`crypto.randomBytes(16)` in the
reference; a fixed labelled test key here for reproducibility).

**No IV** (ECB doesn't chain) — pass `Buffer.alloc(0)` in `workerd`, not
`null` (see the platform quirk above).

`fixtures/golden-vectors.json` has three vectors (small/medium/large, per the
task's suggested set):

| label | plaintext size | ciphertext size | plaintext MD5 | ciphertext MD5 |
|---|---|---|---|---|
| `small_1KB` | 1,024 B | 1,040 B | `81152636...d5872` | `330233db...d173d` |
| `medium_100KB` | 102,400 B | 102,416 B | `5b5eb735...b8b8` | `120534da...36bd8` |
| `large_1MB` | 1,048,576 B | 1,048,592 B | `cde5b3fc...999c8` | `b758e5ae...d1d3a3` |

(Full digests are in the fixture file; truncated here for table width.)

Each vector records: `sizeBytes`, `keyHex`, a documented deterministic
plaintext generator (`byte[i] = (i * 2654435761) mod 256` — reproducible by
anyone, no binary blob needed for the two larger sizes), `plaintextMd5`,
`ciphertextSizeBytes` (cross-checked against the `aesEcbPaddedSize` formula),
and `ciphertextMd5`. The smallest vector (`small_1KB`) additionally embeds
the full `plaintextHex`/`ciphertextHex` for direct byte inspection without
needing to run the generator.

The fixture was produced by `scripts/gen-golden-vectors.mjs` running under
**plain Node** (using the exact reference algorithm), then
`test/golden-vectors.test.ts` independently regenerates the same plaintext
and re-derives ciphertext **inside workerd** and asserts equality against the
fixture — i.e. the fixture is cross-validated as byte-identical between a
real Node.js run (what the actual reference client executes as) and `workerd`
(what the adapter will execute as). This is what T5.5 should assert its own
implementation against.

Note: the openclaw-weixin reference client itself only computes and sends a
plaintext MD5 (`rawfilemd5`) to `getUploadUrl` — it does not compute or send
a ciphertext MD5 over the wire. The ciphertext MD5 is captured in the golden
vectors anyway because the task and T5.5 asked for it (useful as an
additional correctness check on the encryption step itself, decoupled from
anything protocol-specific).

## 4. Memory / CPU measurements and recommendations

### Measured (wall-clock, `CryptoBenchDO` inside `workerd`, encrypt + both MD5 hashes)

| Payload | Wall time (proxy for CPU time) | Ciphertext size |
|---|---|---|
| 1 MB | ~7 ms | 1,048,592 B |
| 5 MB | ~28 ms | 5,242,896 B |
| 10 MB | ~52 ms | 10,485,776 B |
| 25 MB | ~120–150 ms | 26,214,416 B |

Roughly linear at ~5 ms/MB. Exploratory (not part of the checked-in suite,
run manually during this spike) probes at 40/60/80/100/150 MB all completed
in **under 1 second of wall time even at 150 MB**, confirming CPU cost scales
linearly and stays trivial well past any size we'd actually allow.

**CPU-time conclusion**: encryption itself is not the CPU constraint the
design spec worried about. See "Spec correction" below.

### Why there's no real peak-memory number here

`process.memoryUsage()` under `nodejs_compat` is a **stub in workerd** — it
returns `{rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0}`
unconditionally, regardless of actual allocation (verified: logged raw output
before/after a 25 MB encrypt, both all-zero). It is not wired to real isolate
memory accounting. This is worth flagging for anyone else who reaches for it
expecting Node-like behavior.

Separately: Cloudflare's own docs confirm **the 128 MB per-isolate memory
limit is enforced only when deployed to Cloudflare's network, not in local
dev** (`wrangler dev`/Miniflare). Confirmed empirically here too: a 150 MB
synthetic payload completed successfully both under `vitest-pool-workers` and
under real `wrangler dev --local` — there is no way to observe the actual
production OOM boundary from this spike's local environment.

Given that, peak memory is an **analytical estimate**, not a measurement:

- plaintext buffer: N bytes (already resident when this step starts)
- `cipher.update()` + `cipher.final()` + `Buffer.concat()` to assemble the
  ciphertext: a second ~N-byte buffer, transiently coexisting with an
  internal partial buffer during the concat (~3N briefly)
- both plaintext and ciphertext buffers held simultaneously for the two MD5
  passes: ~2N steady-state
- **estimate: ~2.5–3× the plaintext size as peak working set** for this step
  alone (excludes whatever buffered the incoming request body before this
  step, and excludes the CDN `PUT`, which streams from the already-formed
  ciphertext buffer and doesn't add another full copy)

Against the platform's 128 MB per-isolate ceiling (confirmed current via
Cloudflare docs, shared across all concurrent requests in that isolate, plus
the DO's own state, plus V8/runtime baseline overhead), a 3× multiplier means
a **10 MB attachment** peaks at ~30 MB — about 23% of the isolate budget,
leaving generous headroom for concurrency and everything else sharing that
isolate.

### Recommendations

- **Hard max attachment size: 10 MB.** Conservative relative to the 128 MB
  ceiling (leaves >75% headroom even under the estimate above, since the
  estimate can't be verified locally), and CPU cost at that size is
  negligible (~50 ms measured). If product requirements need larger
  attachments, 15 MB is still defensible under the same reasoning (~45 MB
  peak, ~35% of budget) — but validate against the platform's new (June 2026)
  per-invocation **Memory Usage** dashboard metric (P50/P90/P99/P999,
  `developers.cloudflare.com/changelog/post/2026-06-30-memory-usage-metrics/`)
  once this is actually deployed, since that's the only way to get a real
  number instead of an estimate.
- **`limits.cpu_ms: 5000`** (5 seconds) for the crypto/upload code path.
  Measured worst-case-in-scope (25 MB) is ~150 ms; even an unrealistic 100 MB
  payload measured under 500 ms. 5000 ms gives >30× headroom over the
  recommended 10 MB cap's actual cost, while still being a deliberate,
  bug-catching ceiling rather than relying on the (also sufficient) 30 s
  platform default. Note `limits.cpu_ms` is a whole-Worker-script setting in
  `wrangler.jsonc` (not per-route/per-DO-method) — if other adapter
  operations sharing the same Worker/DO (e.g. §14's flagged SILK voice
  transcoding via `silk-wasm`) turn out to need more, that's a separate
  budget decision outside this spike's scope, and the two should be
  reconciled, not silently summed.

## Spec correction (per `CLAUDE.md` §4)

**What the design spec said** (`docs/design-spec.md` §14, "Runtime
implications"): *"...budget CPU time above the 30s default for encrypt+upload
of larger files."*

**What's actually true**: the encrypt+hash step itself is not a meaningful
CPU-time risk at any attachment size this spike recommends allowing (~5
ms/MB; 10 MB ≈ 50 ms; even a 25 MB outlier ≈ 150 ms — all far under 1% of the
30 s default). Separately, the CDN `PUT` upload is network I/O, which
Cloudflare's docs explicitly state **does not count toward CPU time at all**
("Waiting on network requests... does not count toward CPU time" —
`developers.cloudflare.com/workers/platform/limits/#cpu-time`). So neither
half of "encrypt+upload" actually pressures the 30 s CPU budget. The real
constraint this spike found is **memory** (the 128 MB per-isolate ceiling),
not CPU — see the recommendations above.

This has been corrected in `docs/design-spec.md` §14 in the same change as
this spike (see the "Correction from an earlier draft" note added there),
per `CLAUDE.md` §4's doc-first discipline. The spec's underlying concern
("don't let a default limit silently break large-file uploads") is still
valid — it was just pointing at the wrong resource.

## Cross-checked outside vitest

In addition to `vitest-pool-workers`, `wrangler dev --local` was run
directly and hit with `curl` against the same `CryptoBenchDO`. The returned
`plaintextMd5` for a 1 MB synthetic payload matched the golden fixture's
`large_1MB.plaintextMd5` exactly (`cde5b3fc...999c8`) — same deterministic
generator, confirming the pipeline behaves identically whether driven by the
test runner or a real dev server. (`ciphertextMd5` differed as expected: the
DO's benchmark key and the golden-vector fixture's key are intentionally
different constants.)

## Environment note (unrelated to the crypto finding, but blocked initial setup)

The repo's pinned Node (`nvm`'s active version, v12.22.1) is too old to run
current `wrangler`/`vitest` (`npx wrangler --version` failed outright:
`Unexpected token '?'`, a syntax error from parsing modern JS with a Node
that predates it). This spike was run using `v24.14.1`, already installed
via `nvm` locally but not the active/default version. Worth resolving
project-wide (`.nvmrc`/`engines` field) before Phase 5 implementation work
starts for real, since the same issue will block anyone else picking up
adapter work — flagging here rather than fixing silently, since it's outside
this spike's declared scope (`spikes/s0.4-crypto-feasibility/` only).

## File index

- `src/aes-ecb.ts` — reference-equivalent native `node:crypto` implementation.
- `src/ecb-fallback.ts` — verified `SubtleCrypto`-based fallback (not used by default).
- `src/worker.ts` + `CryptoBenchDO` — minimal Worker/DO harness for the bench.
- `test/native-feasibility.test.ts` — NIST/RFC1321 known-answer vector tests, inside workerd.
- `test/ecb-fallback.test.ts` — fallback verification, inside workerd.
- `test/golden-vectors.test.ts` — fixture cross-validation, inside workerd.
- `test/memory-cpu.bench.test.ts` — the 1/5/10/25 MB timing bench.
- `scripts/gen-golden-vectors.mjs` — regenerates `fixtures/golden-vectors.json` (plain Node).
- `fixtures/golden-vectors.json` — the golden vectors T5.5 should assert against.
