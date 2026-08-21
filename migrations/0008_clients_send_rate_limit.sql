-- T6.3: nullable operational override for the owning client's conservative
-- outbound-send ceiling. NULL means the documented gateway default; this is
-- intentionally not a public API field, because changing a ban-protection
-- limit is an operator/support action rather than end-user message data.
ALTER TABLE clients ADD COLUMN send_rate_limit_per_minute INTEGER
  CHECK (send_rate_limit_per_minute IS NULL OR send_rate_limit_per_minute > 0);
