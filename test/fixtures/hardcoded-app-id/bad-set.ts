// VIOLATION (planted): same mistake, Headers.set() form.
export function buildHeaders(headers: Headers): void {
  headers.set("iLink-App-Id", "bot");
}
