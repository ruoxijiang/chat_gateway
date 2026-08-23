/** Browser-facing session bridge for the UI-owned client dashboard. The UI
 * host cookie must not be exposed to the public OAuth-only `/v1/clients`
 * surface; the API service binding validates it at the private endpoint. */
export async function proxyDashboardClients(request: Request, env: Pick<Env, "API">): Promise<Response> {
  const rawSessionCookie = request.headers.get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("cg_session="));
  const headers = new Headers();
  if (rawSessionCookie) headers.set("cookie", rawSessionCookie);
  const url = new URL(request.url);
  return env.API.fetch(new Request(`https://chat-gateway-api.internal/_internal/ui/clients${url.search}`, {
    method: "GET",
    headers,
  }));
}
