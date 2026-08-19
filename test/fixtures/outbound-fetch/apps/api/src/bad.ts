// Fixture only — proves no-outbound-fetch.test.ts's detector isn't vacuous.
// Not real production code; never imported.
export async function badDirectPlatformCall(): Promise<Response> {
  return fetch("https://weixin.qq.com/some/endpoint");
}
