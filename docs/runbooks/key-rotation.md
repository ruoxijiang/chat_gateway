# T12.1 master-key rotation

Use this runbook only in **staging** first. It is designed for zero downtime:
the Durable Object retains both key generations while the scheduled coordinator
re-wraps each encrypted client credential and attachment platform reference.

## Prerequisites

- The staging API Worker is deployed and its five-minute scheduled handler is
  active.
- Have the existing `v1` key material and a newly generated 32-byte base64 key
  for `v2`. Do not paste either into source control, a ticket, or a command
  history.
- The staging D1 database is backed up or is otherwise disposable.

## Staged procedure

1. Install `MASTER_KEY_RING_JSON` as a Worker secret containing both `v1` and
   `v2`, and set `MASTER_KEY_CURRENT_ID` to `v1`. Deploy this configuration and
   perform a normal staged send/receive smoke check. Existing blobs must still
   decrypt while new writes remain `v1`.
2. Install the temporary `MASTER_KEY_ROTATION_TARGET_KEY_ID` secret with value
   `v2`. The existing five-minute cron now processes up to 100 candidate
   clients per invocation. It calls the owning Durable Object, which re-wraps
   the client's credential blob and encrypted attachment references without
   recovering plaintext into the API Worker.
3. Inspect the Worker logs for `master key rotation failed for client`. Resolve
   any failure before proceeding; the target-key secret makes the next cron
   retry unresolved rows.
4. Query staging D1 without selecting blob values. The first two checks must
   contain no non-`v2` rows, and both parity checks must return `0`, before the
   key switch:

   ```sql
   SELECT key_id, COUNT(*) FROM clients
   WHERE credential_blob IS NOT NULL
   GROUP BY key_id;

   SELECT key_id, COUNT(*) FROM attachments
   WHERE platform_ref_blob IS NOT NULL
   GROUP BY key_id;

   SELECT COUNT(*) AS inconsistent_client_encryption FROM clients
   WHERE (credential_blob IS NULL) != (key_id IS NULL);

   SELECT COUNT(*) AS inconsistent_attachment_encryption FROM attachments
   WHERE (platform_ref_blob IS NULL) != (key_id IS NULL);
   ```

5. Remove `MASTER_KEY_ROTATION_TARGET_KEY_ID`, then set
   `MASTER_KEY_CURRENT_ID` to `v2`. Keep both `v1` and `v2` in
   `MASTER_KEY_RING_JSON` during the staging observation period; removing
   `v1` is a separate, deliberate retirement after the drill evidence is
   reviewed.
6. Re-run the normal staging send/receive smoke test and record the time,
   affected client count, both D1 aggregate results, and outcome in the T12.1
   drill record. Do not claim the drill complete until all remain available
   with no schema migration.

## Current deployment status

The staging drill completed on **2026-08-23 at 11:24 UTC**.

- The staging ring retained both `v1` and `v2`; the temporary rotation target
  was removed after the coordinator completed, and the active key ID is `v2`.
- Affected client credentials: `v2 = 1`; no encrypted attachment references
  were present.
- Encryption-column parity checks: client inconsistencies `0`; attachment
  inconsistencies `0`.
- Post-switch smoke result: the re-paired WeChat client remained `connected`,
  completed a successful poll with zero failures, and persisted an inbound text
  message under `v2` without a schema migration.

Keep `v1` in the ring through the planned staging observation period. Its
removal remains a separate, deliberate retirement decision.
