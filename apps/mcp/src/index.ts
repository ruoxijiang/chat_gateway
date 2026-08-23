import {
  createMcpHandler,
  fromJsonSchema,
  hostHeaderValidationResponse,
  McpServer,
  originValidationResponse,
  type JsonSchemaType,
} from "@modelcontextprotocol/server";
import { TOOLS, type JsonSchemaObject } from "@chat-gateway/contracts/mcp-tools";

interface McpEnv {
  // Comma-separated hostnames, provisioned per deployment as Worker secrets.
  // Empty/missing is fail-closed for Host validation.
  MCP_ALLOWED_HOSTNAMES?: string;
  // Browser origins are opt-in; a missing value rejects every Origin header.
  // This is an inbound guard only — it does not add CORS response headers.
  MCP_ALLOWED_ORIGIN_HOSTNAMES?: string;
}

function configuredHostnames(value: string | undefined): string[] {
  return value?.split(",").map((hostname) => hostname.trim()).filter(Boolean) ?? [];
}

function toSdkJsonSchema(schema: JsonSchemaObject): JsonSchemaType {
  // C1.6 is intentionally readonly so its literal field-set proofs survive
  // compilation. The SDK's JSON-Schema declaration is mutable, but it only
  // reads these objects; this is a readonly-to-mutable type boundary, not an
  // unverified tool-shape cast.
  return schema as JsonSchemaType;
}

function notImplementedToolCall() {
  return {
    isError: true,
    content: [{ type: "text" as const, text: "Tool execution is not available until T9.2." }],
  };
}

function createServer(): McpServer {
  const server = new McpServer({ name: "chat-gateway-mcp", version: "0.0.0" });

  // Each request receives a new server from createMcpHandler, so this Worker
  // remains stateless. Registering the contract schemas directly makes the
  // SDK's tools/list response the C1.6 wire projection. T9.2 replaces these
  // placeholders with one-to-one REST proxies that forward bearer tokens.
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: fromJsonSchema(toSdkJsonSchema(tool.inputSchema)),
        outputSchema: fromJsonSchema(toSdkJsonSchema(tool.outputSchema)),
      },
      notImplementedToolCall,
    );
  }

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: McpEnv): Promise<Response> {
    const rejected =
      hostHeaderValidationResponse(request, configuredHostnames(env.MCP_ALLOWED_HOSTNAMES)) ??
      originValidationResponse(request, configuredHostnames(env.MCP_ALLOWED_ORIGIN_HOSTNAMES));
    if (rejected) return Promise.resolve(rejected);
    return handler.fetch(request);
  },
} satisfies ExportedHandler<McpEnv>;
