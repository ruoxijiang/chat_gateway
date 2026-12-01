import {
  createMcpHandler,
  fromJsonSchema,
  hostHeaderValidationResponse,
  McpServer,
  originValidationResponse,
  type JsonSchemaType,
} from "@modelcontextprotocol/server";
import { MCP_DISCOVERABLE_SCOPES, TOOLS, type JsonSchemaObject } from "@chat-gateway/contracts/mcp-tools";
import { MAX_INLINE_MEDIA_BYTES } from "@chat-gateway/contracts/media";

interface McpEnv {
  // The sole operational binding. The API Worker owns authentication,
  // authorization, validation, persistence, and every business rule.
  API: Fetcher;
  // Comma-separated public hostnames, configured per deployment as Worker vars.
  // Empty/missing is fail-closed for Host validation.
  MCP_ALLOWED_HOSTNAMES?: string;
  // Browser origins are opt-in; a missing value rejects every Origin header.
  // This is an inbound guard only — it does not add CORS response headers.
  MCP_ALLOWED_ORIGIN_HOSTNAMES?: string;
  // Public OAuth authorization-server origin for this deployment. The MCP
  // Worker is the protected resource; the API Worker owns OAuth state.
  OAUTH_AUTHORIZATION_SERVER?: string;
  // Canonical protected-resource URI. Service-binding requests retain this
  // public origin so the API Worker validates the OAuth token's audience
  // against the MCP resource rather than an internal placeholder hostname.
  MCP_RESOURCE_URI?: string;
}

function configuredHostnames(value: string | undefined): string[] {
  return value?.split(",").map((hostname) => hostname.trim()).filter(Boolean) ?? [];
}

function protectedResourceMetadataResponse(request: Request, env: McpEnv): Response | undefined {
  const url = new URL(request.url);
  if (
    request.method !== "GET" ||
    (url.pathname !== "/.well-known/oauth-protected-resource" &&
      !url.pathname.startsWith("/.well-known/oauth-protected-resource/"))
  ) return undefined;

  // OAuth discovery must advertise the resource hostname that Codex actually
  // connects to, rather than the API Worker's private service-binding origin.
  // Host validation above makes this origin an allowlisted public endpoint.
  if (!env.OAUTH_AUTHORIZATION_SERVER) {
    return Response.json({ error: "OAuth authorization server is not configured." }, { status: 503 });
  }
  return Response.json({
    resource: url.origin,
    authorization_servers: [env.OAUTH_AUTHORIZATION_SERVER],
    bearer_methods_supported: ["header"],
    scopes_supported: MCP_DISCOVERABLE_SCOPES,
  });
}

function oauthAuthenticationRequiredResponse(request: Request): Response {
  const metadataUrl = new URL("/.well-known/oauth-protected-resource", request.url);
  const scope = MCP_DISCOVERABLE_SCOPES.join(" ");
  return Response.json(
    { error: "unauthenticated" },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}", scope="${scope}"`,
      },
    },
  );
}

function toSdkJsonSchema(schema: JsonSchemaObject): JsonSchemaType {
  // C1.6 is intentionally readonly so its literal field-set proofs survive
  // compilation. The SDK's JSON-Schema declaration is mutable, but it only
  // reads these objects; this is a readonly-to-mutable type boundary, not an
  // unverified tool-shape cast.
  return schema as JsonSchemaType;
}

type ToolName = (typeof TOOLS)[number]["name"];
type ToolArguments = Record<string, unknown>;

/** `btoa` accepts a binary string rather than a Uint8Array. Chunking avoids
 * spreading a 10 MiB attachment into one variadic call while preserving the
 * exact byte sequence for the JSON-only MCP transport. */
function base64Encode(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    let chunk = "";
    const end = Math.min(offset + chunkSize, bytes.length);
    for (let index = offset; index < end; index += 1) chunk += String.fromCharCode(bytes[index]!);
    chunks.push(chunk);
  }
  return btoa(chunks.join(""));
}

/**
 * The MCP transport's one intentional translation boundary. It changes only
 * where HTTP transport information lives: MCP arguments become REST path,
 * query, JSON, header, or multipart fields. It never interprets a token,
 * checks a scope, or decides whether a request is allowed.
 */
export function restRequestForTool(
  name: ToolName,
  args: ToolArguments,
  authorization: string | null,
  protectedResourceUri: string,
): Request {
  const headers = new Headers({ Accept: "application/json" });
  if (authorization !== null) headers.set("Authorization", authorization);

  const query = (path: string, keys: readonly string[]) => {
    const url = new URL(path, protectedResourceUri);
    for (const key of keys) {
      const value = args[key];
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  };
  const id = encodeURIComponent(String(args.id));

  switch (name) {
    case "list_clients":
      return new Request(query("/v1/clients", ["cursor", "limit"]), { headers });
    case "list_conversations":
      return new Request(query(`/v1/clients/${id}/conversations`, ["cursor", "limit", "refresh"]), { headers });
    case "list_messages":
      return new Request(query(`/v1/conversations/${id}/messages`, ["cursor", "limit"]), { headers });
    case "download_attachment":
      return new Request(new URL(`/v1/attachments/${id}?delivery=auto`, protectedResourceUri), { headers });
    case "list_contacts":
      return new Request(query(`/v1/conversations/${id}/contacts`, ["cursor", "limit"]), { headers });
    case "send_message": {
      headers.set("Content-Type", "application/json");
      headers.set("Idempotency-Key", String(args.idempotency_key));
      return new Request(new URL(`/v1/conversations/${id}/messages`, protectedResourceUri), {
        method: "POST",
        headers,
        body: JSON.stringify({ content: args.content }),
      });
    }
    case "begin_media_upload": {
      headers.set("Content-Type", "application/json");
      return new Request(new URL("/v1/media/uploads", protectedResourceUri), {
        method: "POST",
        headers,
        body: JSON.stringify({
          client_id: args.client_id,
          ...(args.file_name !== undefined ? { file_name: args.file_name } : {}),
          content_type: args.content_type,
          size_bytes: args.size_bytes,
        }),
      });
    }
  }
}

/** Calls the REST endpoint and projects its exact JSON body into MCP result
 * content. API failures remain API failures; MCP adds only `isError` because
 * its tool-result envelope has no HTTP status field. The text content keeps
 * the API's response bytes intact; structured content is its parsed form. */
export async function executeTool(
  env: Pick<McpEnv, "API" | "MCP_RESOURCE_URI">,
  name: ToolName,
  args: ToolArguments,
  authorization: string | null,
) {
  if (!env.MCP_RESOURCE_URI) throw new Error("MCP_RESOURCE_URI is not configured.");
  const response = await env.API.fetch(restRequestForTool(name, args, authorization, env.MCP_RESOURCE_URI));
  if (name === "download_attachment" && response.ok && response.headers.get("x-attachment-delivery") !== "capability") {
    // Fail closed on a mismatched API deployment before collecting a large
    // binary response. The API chooses the delivery form; MCP only projects it.
    const length = response.headers.get("content-length");
    if (length === null || !/^\d+$/u.test(length) || Number(length) > MAX_INLINE_MEDIA_BYTES) {
      await response.body?.cancel();
      return { isError: true, content: [{ type: "text" as const, text: "Attachment needs streamed download delivery; update the API deployment." }] };
    }
    const bytes = new Uint8Array(Number(length));
    const reader = response.body?.getReader(); let received = 0;
    try {
      if (reader) for (;;) {
        const next = await reader.read(); if (next.done) break;
        if (received + next.value.byteLength > bytes.length) throw new Error("Attachment response exceeds its advertised length");
        bytes.set(next.value, received); received += next.value.byteLength;
      }
      if (received !== bytes.length) throw new Error("Attachment response is truncated");
    } finally { await reader?.cancel().catch(() => undefined); reader?.releaseLock(); }
    const body = {
      id: String(args.id),
      content_type: response.headers.get("content-type") ?? "application/octet-stream",
      size_bytes: bytes.byteLength,
      content_base64: base64Encode(bytes),
    };
    const text = JSON.stringify(body);
    return { content: [{ type: "text" as const, text }], structuredContent: body };
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // The API contract specifies JSON for every response. Preserve a broken
    // upstream body rather than inventing an MCP-specific error vocabulary.
    body = text;
  }
  const content = [{ type: "text" as const, text }];
  return response.ok ? { content, structuredContent: body } : { isError: true, content };
}

function createServer(env: McpEnv, request: Request | undefined): McpServer {
  const server = new McpServer({ name: "chat-gateway-mcp", version: "0.0.0" });

  // Each request receives a new server from createMcpHandler, so this Worker
  // remains stateless. Registering the contract schemas directly makes the
  // SDK's tools/list response the C1.6 wire projection.
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: fromJsonSchema(toSdkJsonSchema(tool.inputSchema)),
        outputSchema: fromJsonSchema(toSdkJsonSchema(tool.outputSchema)),
      },
      (args) => executeTool(
        env,
        tool.name,
        args as ToolArguments,
        request?.headers.get("authorization") ?? null,
      ),
    );
  }

  return server;
}

const handlers = new WeakMap<McpEnv, ReturnType<typeof createMcpHandler>>();

function handlerFor(env: McpEnv) {
  let handler = handlers.get(env);
  if (!handler) {
    handler = createMcpHandler(({ requestInfo }) => createServer(env, requestInfo));
    handlers.set(env, handler);
  }
  return handler;
}

export default {
  fetch(request: Request, env: McpEnv): Promise<Response> {
    const rejected =
      hostHeaderValidationResponse(request, configuredHostnames(env.MCP_ALLOWED_HOSTNAMES)) ??
      originValidationResponse(request, configuredHostnames(env.MCP_ALLOWED_ORIGIN_HOSTNAMES));
    if (rejected) return Promise.resolve(rejected);
    const oauthMetadata = protectedResourceMetadataResponse(request, env);
    if (oauthMetadata) return Promise.resolve(oauthMetadata);
    // The API Worker remains the sole OAuth authority. This transport-level
    // challenge only tells an MCP client where to discover that authority;
    // any supplied bearer credential is forwarded unchanged for API-side
    // validation and scope enforcement.
    if (!request.headers.get("authorization")?.trim()) {
      return Promise.resolve(oauthAuthenticationRequiredResponse(request));
    }
    return handlerFor(env).fetch(request);
  },
} satisfies ExportedHandler<McpEnv>;
