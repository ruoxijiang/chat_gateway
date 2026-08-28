# T12.4 — one-client scaled staging soak

## Scope and limitation

This is the maximum live validation currently possible with the single staging
WeChat account. It exercises one real paired client for 24 hours, but **does
not** demonstrate the implementation plan's original 25-client capacity
target. That target remains open until 25 independently paired staging clients
are available.

No credentials, WeChat identifiers, cursor values, or message contents are
recorded in this file.

## Start baseline

- **Started:** 2026-08-23 13:01 UTC.
- **Client population:** one real staging WeChat client.
- **Health at start:** `connected`; zero consecutive failures; no last error;
  most recent successful poll at 12:55:13 UTC.
- **Inbound persistence at start:** one inbound row, one distinct non-null
  platform message identifier, and therefore no duplicate persisted delivery
  in the observed history.
- **Alert-monitor baseline:** the scheduled run at 12:55 UTC successfully
  queried Queue and Analytics Engine metrics and Cloudflare accepted its alert
  email. A pre-existing `dlq_depth` alert is tracked as a baseline condition;
  this soak must not claim an empty DLQ until the specific queued item has been
  inspected and resolved.

### First live observation — 2026-08-23 14:15 UTC

- The operator sent a second harmless text after the soak began.
- The client remained `connected`, with zero consecutive failures and no last
  error; its successful-poll timestamp advanced to 14:15 UTC.
- Inbound persistence is now two rows with two distinct non-null platform
  message identifiers: no duplicate delivery was observed.
- The operator confirmed receipt of the alert email accepted at 12:55 UTC.

### Presence-refresh smoke — 2026-08-23 14:25 UTC

After the staged T5.6 deployment, the operator left the channel idle past the
previous visible-decay window. The WeChat chat-header subtitle did not return
and no re-pair was needed. This is a live confirmation of the independent
presence refresh; persisted poll health remains the operational authority.

### Four-hour observation — 2026-08-23 16:58 UTC

- The client remained `connected`, with zero consecutive failures and no last
  error; its successful-poll and health timestamps advanced to 16:58 UTC.
- Inbound persistence remained five rows with five distinct non-null platform
  message identifiers, so no duplicate persisted delivery is present in the
  observed history. No new inbound record arrived after the completed R2
  recovery drill.
- The alert-delivery record remains the pre-existing `dlq_depth` baseline.
  Scheduled monitor logs continued to suppress that duplicate condition; no
  additional alert delivery or Worker/DO exception was observed in the
  inspected interval.

### Eight-hour observation — 2026-08-23 20:59 UTC

- The client remained `connected`, with zero consecutive failures and no last
  error; the latest successful poll completed at 20:57 UTC.
- Inbound persistence remains five rows with five distinct non-null platform
  message identifiers and no missing external identifiers. No duplicate or
  cursor-loss evidence was observed.
- The alert monitor recorded another accepted delivery for the existing
  `dlq_depth` condition at 18:55 UTC. Subsequent scheduled runs continued to
  suppress duplicate delivery of that same condition. No Worker/DO exception
  or alert-monitor collection failure was observed in the inspected logs.

### Twelve-hour observation — 2026-08-24 01:00 UTC

- The client remained `connected`, with zero consecutive failures and no last
  error; its latest successful poll completed at 01:00 UTC.
- Inbound persistence remains five rows with five distinct non-null platform
  message identifiers and no missing external identifiers. No duplicate or
  cursor-loss evidence was observed.
- The alert monitor accepted another delivery for the existing `dlq_depth`
  condition at 00:55 UTC. The following scheduled run suppressed that
  duplicate condition, and a fresh Worker/DO log window showed no exceptions
  or alert-monitor collection failure.

### Sixteen-hour observation — 2026-08-24 05:00 UTC

- The client remained `connected`, with zero consecutive failures and no last
  error; its latest successful poll completed at 04:55 UTC.
- Inbound persistence remains five rows with five distinct non-null platform
  message identifiers and no missing external identifiers. No duplicate or
  cursor-loss evidence was observed.
- The prior `dlq_depth` alert-delivery record remained unchanged. Scheduled
  monitor logs continued to suppress that condition, and no Worker/DO
  exception or alert-monitor collection failure was observed.

### Twenty-hour observation — 2026-08-24 09:00 UTC

- The client remained `connected`, with zero consecutive failures and no last
  error; its latest successful poll completed at 09:00:24 UTC.
- Inbound persistence remains five rows with five distinct non-null platform
  message identifiers and no missing external identifiers. No duplicate or
  cursor-loss evidence was observed.
- The alert monitor accepted its expected six-hour repeat delivery for the
  existing `dlq_depth` baseline at 06:55:56 UTC. A fresh 35-second Worker log
  window contained no new Worker/DO exception or alert-monitor collection
  failure; no request activity occurred in that window.

### Twenty-four-hour final observation — 2026-08-24 13:01 UTC

- The client remained `connected`, with zero consecutive failures and no last
  error; its latest successful poll completed at 12:59:34 UTC. The following
  scheduled `ClientSessionDO` event at 13:01:34 UTC completed with outcome
  `ok` and no logged exception.
- Inbound persistence remains five rows with five distinct non-null platform
  message identifiers and no missing external identifiers. No duplicate or
  cursor-loss evidence was observed in the complete window.
- The alert monitor accepted its expected six-hour repeat delivery for the
  existing `dlq_depth` baseline at 12:55:57 UTC. There was no separate alert
  signal or recorded collection/delivery failure in this observation.

### Result classification

- **One-client health and polling:** observed continuously healthy for the
  24-hour window.
- **Inbound deduplication:** five persisted inbound records have five distinct
  non-null platform message identifiers; no duplicate persisted delivery was
  observed.
- **DLQ:** the known nonzero `dlq_depth` condition remained an operational
  baseline. This observation does not treat it as resolved or prove capacity.
- **Notification setting:** as of 2026-08-28, staging suppresses only the
  repeated `dlq_depth` email for this known baseline. The queued message is
  retained for inspection; this is not a resolution of the condition.
- **Eviction recovery:** observed separately in the fault and eviction
  evidence below.
- **25-client capacity:** not exercised and remains a production-expansion
  gate.

## Observation protocol

Every four hours during the 24-hour window, record only these non-sensitive
facts from the staging database and logs:

1. client health (`status`, last successful poll time, consecutive failures,
   and last error code);
2. inbound-row count versus distinct non-null platform message identifiers;
3. whether alert-monitor Queue/Analytics collection or email delivery failed;
4. whether any new Worker/DO exception occurred; and
5. whether the existing DLQ alert changed or additional DLQ alerts appeared.

The recurring T12.4 observation is attached to this task. A change is an
incident candidate; it is not silently normalized into the next baseline.

## Fault and eviction evidence

The already-observed staging recovery checks remain part of the evidence but
are not substituted for the 24-hour observation:

- A Worker deployment reset a live ClientSessionDO at 12:54 UTC; the next
  alarm completed under the new deployment and the persisted client remained
  connected with a successful poll at 12:55:13 UTC.
- A real iLink `-14` re-authentication state was previously recovered by
  re-pairing, followed by a successful poll and one persisted inbound message.
- At 14:36 UTC, the staging-only, one-shot D1 health-write fault was injected
  after the ClientSessionDO had safely persisted its own state. The expected
  structured error was recorded, no platform message was sent, and the next
  alarm completed under the normal deployment with the client still
  `connected`, zero consecutive failures, and no recorded platform error.
- At 14:51 UTC, an operator-supplied attachment included a URL but not the
  complete encrypted CDN descriptor required by WeChat media decryption. The
  old parser accepted it too far and produced two transient poll failures;
  no R2 object, attachment row, or inbound message was stored. A tested
  staging fix now classifies incomplete descriptors as unsupported content.
  The next poll at 14:56 UTC advanced successfully, returning the client to
  `connected` with zero failures and no last error. This is incident evidence,
  not evidence that the R2 fault drill has completed.
- At 15:12 UTC, a normal inbound image using WeChat's alternate image-key
  descriptor was persisted successfully after the compatibility correction.
  The observed metadata then showed three distinct inbound messages, one
  attachment-bearing message, and one attachment row; client health was
  `connected` with zero failures.
- At 15:17 UTC, the staging-only R2 write drill fired once against a valid
  image. The client recorded the expected injected error and one transient
  failure while inbound-message and attachment-row counts remained unchanged.
  The normal configuration was restored immediately. At 15:22 UTC, automatic
  retry restored `connected` health with zero failures and no last error.
  WeChat returned two distinct queued image records in that retry cycle, so
  inbound and attachment-row counts both advanced from three/one to five/three.
  All five persisted inbound records have distinct platform message
  identifiers: the retry did not create a duplicate persisted delivery.

## Completion rule

At 2026-08-24 13:01 UTC, summarize the observation table and classify each
claim separately:

- one-client health/poll continuity;
- observed inbound deduplication;
- DLQ non-growth relative to its documented nonzero baseline;
- observed eviction recovery; and
- unavailable claim (25-client capacity).

Do not label the one-client soak as capacity proof. The original 25-client
exercise is accepted as a **production-expansion gate**: complete it before
raising the service above its present personal/small-scale boundary. This
document records the constrained one-client result truthfully.
