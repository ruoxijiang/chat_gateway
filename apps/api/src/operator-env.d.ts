// UI_ORIGIN is intentionally an operator-managed Worker binding rather than
// a checked-in environment value: each Cloudflare account has a different UI
// host. T6.1 already consumes it for lifecycle re-pair links; T7.3 uses the
// same trusted origin for the OAuth login hand-off. Keep it declared across
// `wrangler types` regeneration, which only sees checked-in bindings.
interface Env {
  UI_ORIGIN: string;
}
