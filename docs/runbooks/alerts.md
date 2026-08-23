# Alert response

## Client failures

Inspect the client's persisted health and platform error; re-pair only after confirming the owner can safely do so.

## DLQ depth

Inspect and repair the producer/consumer failure before replaying messages. Preserve the original envelope and idempotency key.

## DO duration

Compare GB-s per active client against S0.3. At 80% of budget, reduce active polling demand or perform the T11.4 decision review before adding clients.
