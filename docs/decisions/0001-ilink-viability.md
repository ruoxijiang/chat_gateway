# 0001 — iLink App-Id and ToS viability (OQ5 / gate G1)

- **Status**: **superseded below — gate G1 is open by product-owner risk
  acceptance, not by a documented Tencent/OpenClaw ruling.** The desk-research
  finding ("no answer obtainable") stands as written and is not overwritten;
  see "Addendum: risk-acceptance ruling" for what actually opens G1.
- **Task**: S0.1 (`docs/implementation-plan.md`)
- **Answers**: OQ5 (`docs/implementation-plan.md` §1), §12 "WeChat-specific risk"
  item 1, §15 Q5 (`docs/design-spec.md`)
- **Date**: 2026-08-17 (desk research); addendum 2026-08-17

## Ruling

**No answer obtainable — from desk research alone.**

This is a negative result under plan §1 (OQ5 status table): G1 stays shut.
Per S0.1's scheduling note, a clear "not permitted" finding would have been
filed immediately rather than waiting for the timebox — that did not happen,
because no source, official or informal, addresses the question either way.
This is not a finding of "not permitted"; it is the absence of any documented
answer to find.

## Scope of this memo

This covers only the desk-research work item in S0.1 ("Work" bullet 1 and 2:
`docs.openclaw.ai` and `Tencent/openclaw-weixin@cef0bfc3`), plus a check of
whether the parent OpenClaw framework publishes commercial terms. **Direct
outreach to Tencent/OpenClaw (S0.1's third work item) has not been attempted
and is explicitly out of scope for this memo and for the agent that wrote it**
— that decision belongs to the user, per this task's instructions, and is
being handled separately. The plan's 10-business-day timebox in S0.1 runs
"from first outreach"; since no outreach has occurred, **the timebox has not
started**.

## Evidence

### 1. `docs.openclaw.ai` (OpenClaw's own documentation)

- The WeChat channel page (`/channels/wechat`, fetched via its `.md`
  Markdown export for the unrendered source) is purely operational: install,
  QR login, multi-account setup, access control, compatibility matrix, a
  sidecar-process bug writeup, and troubleshooting. It contains **no**
  mention of `iLink-App-Id`, app-id registration, terms of service, rate
  limits, quotas, or commercial/multi-tenant use. It explicitly states the
  WeChat integration is external, Tencent-owned code ("OpenClaw core stays
  channel-agnostic... Tencent iLink API calls... are owned by the external
  plugin"), i.e. OpenClaw's own docs disclaim authority over iLink terms.
- The full site index (`sitemap.xml`, `llms.txt`) contains no `terms`,
  `tos`, `legal`, `license`, `acceptable-use`, or `pricing` page anywhere in
  the documented tree. The only usage-policy-shaped page found,
  `/clawhub/acceptable-usage`, governs what ClawHub (OpenClaw's plugin
  marketplace) will host — content policy for publishers, not downstream
  commercial/multi-tenant use of a channel plugin. It says nothing about
  building a commercial product on top of OpenClaw or its channels.
- The `openclaw.ai` landing page has no visible link to a terms-of-service
  or commercial-use policy either.

**Conclusion**: OpenClaw publishes no terms bearing on commercial use of
itself or of the WeChat/iLink channel specifically, and its own docs point
away from itself as an authority on iLink terms.

### 2. `github.com/Tencent/openclaw-weixin` at `cef0bfc3`, via GitHub's API

- **Repo authenticity**: confirmed via `api.github.com/repos/Tencent/openclaw-weixin`
  — owned by the `Tencent` org (`owner.id: 18461506`), consistent with the
  verification already on record in `docs/design-spec.md` §3.
- **License**: `LICENSE` at the pinned commit is standard MIT text
  ("openclaw-weixin is licensed under the MIT... Permission is hereby
  granted, free of charge... to deal in the Software without restriction,
  including without limitation the rights to use, copy, modify, merge,
  publish, distribute, sublicense, and/or sell copies..."), under a Tencent
  copyright header. No additional field-of-use, commercial, or multi-tenant
  restriction is layered on top of the MIT grant in the file itself.
  (Note: GitHub's automatic license detector reports `"Other"/NOASSERTION`
  for this repo — almost certainly because Tencent's boilerplate preamble
  line confuses the classifier, not because the text deviates from MIT; the
  file was read directly rather than trusting the classifier.) **This
  license question is unambiguous and answered** — it is the app-id/ToS
  question that is not.
- **No registration path exists in code.** `src/api/api.ts` reads
  `iLink-App-Id` from `pkg.ilink_appid`, a literal in `package.json`
  (`"ilink_appid": "bot"`), at module load time. There is no environment
  variable, no CLI flag, no config-schema key (checked
  `src/config/config-schema.ts`), and no other code path anywhere in the
  repo tree (`git/trees/cef0bfc3?recursive=1`, full listing inspected) that
  can override this value. Every deployment of this plugin, regardless of
  operator, sends the identical, generic `"bot"` app-id.
- **No CONTRIBUTING.md, no SECURITY.md, no docs/ directory** in the repo —
  confirmed against the full recursive tree listing at the pinned commit.
  There is nowhere in the repo itself pointing to a registration process or
  a terms document.
- **Issue/PR search via GitHub's search API** (`repo:Tencent/openclaw-weixin`
  scoped queries) found **zero** issues or PRs mentioning "app-id",
  "commercial", "multi-tenant", or "quota" (search confirmed functional:
  an unscoped query against the same repo returns 256 results). "rate
  limit" returns two results (issue #216, PR #184) — both are about
  *undocumented, opaque* server-side behavior: consecutive media sends
  intermittently return a business error code (`ret=-2`) with no
  Tencent-published explanation of whether it signals rate limiting, an
  expired `context_token`, or a media-policy rejection; a community
  contributor's downstream fork improved client-side error surfacing but
  could not resolve the ambiguity because the classification isn't
  documented anywhere. This is evidence that limits exist and are enforced
  server-side, and is relevant to §12 risk 2 (ban exposure) and OQ4 — but it
  is not evidence bearing on OQ5 (whether a *distinct, registered* app-id or
  commercial/multi-tenant operation is *permitted*).

**Conclusion**: the repository provides no registration mechanism, no ToS
document, and no community discussion of the commercial/multi-tenant
question — consistent with "no answer obtainable," not with a considered
"generic id is fine" position.

### 3. What would have counted as an answer, and did not appear

Per S0.1's "Done when," any of the following would have closed this
early: a documented `iLink-App-Id` registration process; an explicit
Tencent/OpenClaw ToS clause permitting or prohibiting third-party
commercial/multi-tenant operation; or a maintainer/issue-thread ruling on
the question. None of these exist in the sources checked. The absence is
itself the finding — not a weak signal stretched into "permitted," and not
silence read as "not permitted."

## Decision: proceed / pivot / stop

**Named decision: pause Phase 5 planning; do not proceed past this point on
desk research alone.** Per plan §2, a negative OQ5 (which "no answer
obtainable" is, per the OQ5 status table in plan §1) keeps gate G1 shut and
authorizes pulling Phase 13 (Telegram Bot API) forward as the phase-1
adapter. This memo does not itself trigger that pivot — it files the desk-
research half of S0.1 as exhausted and negative, consistent with S0.1's own
instruction that the timebox is measured from *first outreach*, which has
not happened.

**What remains, and whose decision it is**: the only path left to close OQ5
positively (or to a clear "not permitted") is direct outreach to
Tencent/OpenClaw. That is explicitly out of scope for the agent that wrote
this memo, per this task's instructions, and is being handled by the user
separately. Once outreach begins, S0.1's 10-business-day timebox starts, and
plan §1's "End of Week 4" hard deadline governs regardless of when in that
window outreach was initiated.

## Addendum: risk-acceptance ruling (2026-08-17) — this is what opens gate G1

**This is a deliberate risk acceptance by the product owner, not a resolution
of OQ5's underlying question.** The evidence above is unchanged: there is
still no documented Tencent/OpenClaw position on third-party commercial or
multi-tenant use of the iLink protocol, and none was sought via direct
outreach before this ruling — S0.1's "direct outreach" path was not taken.
Anyone relying on this memo later should not read it as "Tencent confirmed
this is permitted." It is not that. It is: *the user chose to proceed without
that confirmation, for stated reasons, and accepted the residual risk.*

**Ruling, verbatim from the user**: proceed as if OQ5 resolves permitted,
under the existing generic `iLink-App-Id: "bot"` (no separate app-id
registration attempted — none exists to attempt, per the evidence above).
Rationale given: the service is intended as "hopefully production-ready [in
engineering quality], but personal use" — i.e., built with the rigor of a
real product, but operated at personal/small-scale rather than as a broad
public commercial multi-tenant SaaS. On that basis, the user judged the legal
exposure acceptable to carry without a confirmed ToS answer.

**What this does and does not change**:
- **Gate G1 (plan §2) is now open.** Phase 5 (WeChat adapter) and S0.2
  (fixture recording, which was G1-gated) may proceed.
- It does **not** change §12's WeChat-specific risk assessment in
  `docs/design-spec.md` — both named risks there (app-id/ToS viability, and
  end-user ban exposure tied to the owner's real WeChat identity) are still
  live and still apply; this ruling accepts them rather than resolving them.
  Rate-limiting evidence found above (issue #216, PR #184 — undocumented
  `ret=-2` errors on consecutive media sends) is a live example of the ban-
  exposure risk and is unaffected by this ruling.
- It does **not** retroactively make "permitted under generic id" a documented
  fact anywhere else in the repo. Any future task or contract that cites OQ5's
  status should cite *this addendum* (a risk-acceptance ruling with a named
  owner and date), not imply Tencent confirmation.
- **Scale caveat**: if actual usage grows beyond "personal," this ruling's own
  stated rationale no longer holds and OQ5 should be re-opened — this is
  intentionally not a permanent closure of the question, only a decision to
  proceed for now, at the stated scale.
- The 10-business-day timebox in S0.1 never started (no outreach occurred)
  and is now moot — this ruling supersedes the need for it.

## Cross-references

- `docs/implementation-plan.md` §1 (OQ5 row), §2 (gate G1 consequences),
  S0.1 task entry — both updated to reflect this addendum.
- `docs/design-spec.md` §12 "WeChat-specific risk," §15 Q5, §3 (repo
  authenticity verification).
