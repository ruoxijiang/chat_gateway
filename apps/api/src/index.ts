import { handleInboundQueueBatch } from "./inbound-queue-consumer.js";
import { handleOutboundQueueBatch, isOutboundQueueBatch } from "./outbound-queue-consumer.js";
import { handleClientEventsQueueBatch, isClientEventsQueueBatch } from "./client-events-queue-consumer.js";
import { dispatchOAuthProtocolRequest, isOAuthProtocolRequest } from "./oauth-provider.js";
import { handleConsentInternal } from "./consent-handler.js";
import { handleUiSessionClients } from "./ui-session-handler.js";
import { handleUiVerifyCode } from "./ui-pairing-handler.js";
import { handleUiWechatPairingDisclosure } from "./ui-disclosure-handler.js";
import { handleUiDeleteClient, handleUiRepairClient } from "./ui-client-management-handler.js";
import { handleUiClientConversations, handleUiConversationMessages } from "./ui-inbox-handler.js";
import { handleUiAdminRequest } from "./ui-admin-handler.js";
import { handleUiManagement } from "./ui-management-handler.js";
import { runAlertMonitor } from "./alert-monitor.js";
import { runMasterKeyRotation } from "./master-key-rotation.js";
import { reconcileOAuthRevocations } from "./oauth-revocation.js";
import { oauthApi } from "./oauth-provider.js";
import { buildApiError } from "@chat-gateway/core";
import { applyEdgeProtections } from "./edge-protection.js";
import { handleAuthorizedRequest, handleRequest, jsonError, matchRoute } from "./router.js";
// T4.2: side-effect import — this is what actually calls registerHandler()
// for listClients/createClient/getClient/deleteClient/submitVerifyCode.
// router.ts stays handler-agnostic (T4.1: "real handlers land … via
// registerHandler()"); this Worker's own entry point is the one place that
// has to know every handler module exists, same reasoning as the
// ClientSessionDO re-export below.
import "./handlers/clients.js";
// T4.3: same side-effect-import pattern, for listConversations/listMessages/
// sendMessage/setTyping/listContacts (conversations.js) and uploadMedia
// (media.js).
import "./handlers/conversations.js";
import "./handlers/media.js";
import "./handlers/attachments.js";
import "./handlers/admin-content.js";

// Re-exported so wrangler's durable_objects binding (apps/api/wrangler.jsonc)
// can resolve the class from this Worker's main script. T4.2: this is the
// apps/api subclass (client-session-do.ts), not packages/core's class
// directly — the subclass is where MockAdapter gets wired in as the
// production default (see that file's header for why it can't live in core).
export { ClientSessionDO } from "./client-session-do.js";
export { OAuthCodeExchangeDO } from "./oauth-code-exchange-do.js";

async function authCodeExchangeStub(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | undefined> {
  if (new URL(request.url).pathname !== "/token" || request.method !== "POST") return undefined;

  const body = await request.clone().arrayBuffer();
  const form = new URLSearchParams(new TextDecoder().decode(body));
  if (form.get("grant_type") !== "authorization_code" || !form.get("code")) return undefined;

  // The DO name contains only a digest. Authorization codes are bearer
  // credentials and must not appear in DO identity/diagnostic metadata.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(form.get("code")!));
  const codeDigest = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const stub = env.OAUTH_CODE_EXCHANGE.getByName(`authorization-code:${codeDigest}`);
  const lease = await stub.acquire();
  if (!lease.acquired) {
    const retryAfterSeconds = Math.max(1, Math.ceil(lease.retryAfterMs / 1000));
    return Response.json(
      { error: "temporarily_unavailable", error_description: "Authorization code exchange is in progress." },
      { status: 503, headers: { "retry-after": String(retryAfterSeconds) } },
    );
  }
  try {
    return dispatchOAuthProtocolRequest(request, env, ctx);
  } finally {
    await stub.release(lease.id);
  }
}

export default {
  // T4.1: every C1.2 route now dispatches through the router (§8's full
  // registry, not a blanket placeholder) — a matched route with no
  // registered handler yet still 501s per-operation (router.ts), which is
  // what T2.1's original catch-all did for literally everything. Auth
  // (Phase 7/8) and every real endpoint body land on top of this in Phase 4+.
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const edge = await applyEdgeProtections(request, { token: env.EDGE_TOKEN_LIMIT, ip: env.EDGE_IP_LIMIT });
    if (edge.response) return edge.response;
    request = edge.request;
    const path = new URL(request.url).pathname;
    if (path === "/_internal/consent") return handleConsentInternal(request, env);
    if (path === "/_internal/ui/disclosures/wechat-pairing-risk") return handleUiWechatPairingDisclosure(request, env);
    if (path === "/_internal/ui/clients") return handleUiSessionClients(request, env);
    if (path === "/_internal/ui/me" || path === "/_internal/ui/users" || path === "/_internal/ui/mcp-grants" || /^\/_internal\/ui\/(users\/[^/]+\/(password|deactivate|reactivate)|mcp-grants\/[^/]+(?:\/display-name)?|inbox\/attachments\/[^/]+)$/.test(path)) return handleUiManagement(request, env, path);
    const uiConversations = /^\/_internal\/ui\/clients\/([^/]+)\/conversations$/.exec(path);
    if (uiConversations) {
      try { return handleUiClientConversations(request, env, decodeURIComponent(uiConversations[1]!)); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const uiMessages = /^\/_internal\/ui\/conversations\/([^/]+)\/messages$/.exec(path);
    if (uiMessages) {
      try { return handleUiConversationMessages(request, env, decodeURIComponent(uiMessages[1]!)); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const uiAdminUsers = path === "/_internal/ui/admin/users";
    if (uiAdminUsers) return handleUiAdminRequest(request, env, "/v1/admin/users", "admin:metadata");
    const uiAdminClients = /^\/_internal\/ui\/admin\/users\/([^/]+)\/clients$/.exec(path);
    if (uiAdminClients) {
      try { return handleUiAdminRequest(request, env, `/v1/admin/users/${encodeURIComponent(decodeURIComponent(uiAdminClients[1]!))}/clients`, "admin:metadata"); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const uiAdminConversations = /^\/_internal\/ui\/admin\/users\/([^/]+)\/clients\/([^/]+)\/conversations$/.exec(path);
    if (uiAdminConversations) {
      try { return handleUiAdminRequest(request, env, `/v1/admin/users/${encodeURIComponent(decodeURIComponent(uiAdminConversations[1]!))}/clients/${encodeURIComponent(decodeURIComponent(uiAdminConversations[2]!))}/conversations`, "admin:content"); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const uiAdminMessages = /^\/_internal\/ui\/admin\/users\/([^/]+)\/clients\/([^/]+)\/conversations\/([^/]+)\/messages$/.exec(path);
    if (uiAdminMessages) {
      try { return handleUiAdminRequest(request, env, `/v1/admin/users/${encodeURIComponent(decodeURIComponent(uiAdminMessages[1]!))}/clients/${encodeURIComponent(decodeURIComponent(uiAdminMessages[2]!))}/conversations/${encodeURIComponent(decodeURIComponent(uiAdminMessages[3]!))}/messages`, "admin:content"); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const uiClient = /^\/_internal\/ui\/clients\/([^/]+)$/.exec(path);
    if (uiClient) {
      try { return handleUiDeleteClient(request, env, decodeURIComponent(uiClient[1]!)); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const uiRepair = /^\/_internal\/ui\/clients\/([^/]+)\/re-pair$/.exec(path);
    if (uiRepair) {
      try { return handleUiRepairClient(request, env, decodeURIComponent(uiRepair[1]!)); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const uiVerify = /^\/_internal\/ui\/clients\/([^/]+)\/verify-code$/.exec(path);
    if (uiVerify) {
      try {
        return handleUiVerifyCode(request, env, decodeURIComponent(uiVerify[1]!));
      } catch {
        const err = buildApiError("not_found", { message: "No such route." });
        return jsonError(err.status, err.body);
      }
    }
    if (isOAuthProtocolRequest(request)) {
      const serializedExchange = await authCodeExchangeStub(request, env, ctx);
      if (serializedExchange) return serializedExchange;
      return dispatchOAuthProtocolRequest(request, env, ctx);
    }
    // A raw upload capability deliberately uses bearer syntax but is not an
    // OAuth access token. Dispatch every unauthenticated C1.2 route directly
    // before looking at Authorization so its dedicated handler can validate
    // the narrow, one-use credential instead of OAuthProvider rejecting it.
    const route = matchRoute(request.method, path);
    if (route?.auth === "unauthenticated") return handleAuthorizedRequest(request, env);
    // A missing bearer token is rendered through the public C1.2 error
    // envelope (and the pairing event stream may instead use its UI session).
    // Every bearer request still goes through OAuthProvider's protected
    // resource boundary before application code can inspect it.
    if (!request.headers.has("authorization")) {
      return handleAuthorizedRequest(request, env);
    }
    if (path.startsWith("/v1")) return dispatchOAuthProtocolRequest(request, env, ctx);
    return handleRequest(request, env);
  },
  // T3.4/T4.4: one `queue()` handler serves both chat-gateway-inbound-{env}
  // and chat-gateway-outbound-{env} (wrangler.jsonc's `queues.consumers`
  // array) — Cloudflare does not route to a different exported function per
  // queue, so `isOutboundQueueBatch()` (outbound-queue-consumer.ts) is what
  // tells them apart, by `batch.queue`'s resource name. `batch`'s real
  // runtime Body is always a string on both queues — this Worker's own
  // producers (client-session-do.ts's enqueueInboundEvent/
  // enqueueOutboundRetry) are the only things that ever write to either
  // queue, always with contentType: "text" — but ExportedHandler's ambient
  // `queue()` signature types `batch` as MessageBatch<unknown>, which
  // Message<unknown>.body's `unknown` (not assignable to `string`) makes
  // impossible to pass to either handler without a cast. One explicit cast
  // at this exact trust boundary, not a broader `any`.
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    if (isClientEventsQueueBatch(batch)) {
      await handleClientEventsQueueBatch(batch as MessageBatch<string>, env);
      return;
    }
    if (isOutboundQueueBatch(batch)) {
      await handleOutboundQueueBatch(batch as MessageBatch<string>, env);
      return;
    }
    await handleInboundQueueBatch(batch as MessageBatch<string>, env);
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // T11.3: the monitoring API token is a Wrangler secret and is deliberately
    // not represented in the generated Env type. The monitor fails closed for
    // external metrics until that secret is installed, while D1-backed client
    // failure alerts remain active.
    ctx.waitUntil(runAlertMonitor(env as unknown as import("./alert-monitor.js").AlertMonitorEnv));
    // T12.1: no rotation starts in a normal deployment. An operator first
    // installs a ring containing old+new keys, then installs this temporary
    // target-key secret to run bounded DO-local re-wrap batches, and removes
    // it after validation.
    ctx.waitUntil(runMasterKeyRotation(env as unknown as import("./master-key-rotation.js").RotationCoordinatorEnv));
    // T14.2: D1 already denies the grant before this bounded provider-KV
    // cleanup runs. A failed cleanup remains in oauth_revocation_jobs for the
    // next scheduled pass; it never restores bearer access.
    ctx.waitUntil(reconcileOAuthRevocations(env.DB, oauthApi(env)));
  },
} satisfies ExportedHandler<Env>;
