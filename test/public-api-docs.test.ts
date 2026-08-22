import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ROUTE_SCOPE_TABLE } from "@chat-gateway/contracts/auth";

const root = resolve(import.meta.dirname, "..");
const docsPath = resolve(root, "docs/public-api.md");
const openapiPath = resolve(root, "contracts/openapi.yaml");

interface PublishedOperation {
  operationId: string;
  method: string;
  path: string;
  registry: string;
}

/** Independently extracts the route identity from the YAML's paths block.
 * This deliberately does not call the documentation generator: a stale
 * generated file must fail this test rather than validate itself. */
function openapiOperations(source: string): PublishedOperation[] {
  const paths = source.slice(source.indexOf("paths:\n"), source.indexOf("\ncomponents:\n"));
  const result: PublishedOperation[] = [];
  let path = "";
  let method = "";
  let registry = "";
  for (const line of paths.split("\n")) {
    const pathMatch = /^  (\/[^:]+):$/.exec(line);
    if (pathMatch) {
      path = pathMatch[1]!;
      method = "";
      registry = "";
      continue;
    }
    const methodMatch = /^    (get|post|put|patch|delete):$/.exec(line);
    if (methodMatch) {
      method = methodMatch[1]!.toUpperCase();
      registry = "";
      continue;
    }
    const registryMatch = /^      x-registry: (\w+)$/.exec(line);
    if (registryMatch) {
      registry = registryMatch[1]!;
      continue;
    }
    const operationMatch = /^      operationId: (\w+)$/.exec(line);
    if (operationMatch) result.push({ operationId: operationMatch[1]!, method, path, registry });
  }
  return result;
}

describe("T8.3 public API documentation", () => {
  it("publishes the same method/path/operation registry as C1.2 and the live router", async () => {
    const [docs, openapi] = await Promise.all([readFile(docsPath, "utf8"), readFile(openapiPath, "utf8")]);
    const published = [...docs.matchAll(/<!-- operationId: (\w+) method: (\w+) path: (\S+) registry: (\w+) -->/g)]
      .map((match) => ({ operationId: match[1]!, method: match[2]!, path: match[3]!, registry: match[4]! }));
    const contract = openapiOperations(openapi);
    const router = ROUTE_SCOPE_TABLE.map(({ operationId, method, path, registry }) => ({ operationId, method, path, registry }));
    expect(published).toEqual(contract);
    expect(router).toEqual(contract);
  });

  it("puts the no-origination and WeChat history constraints in the overview", async () => {
    const docs = await readFile(docsPath, "utf8");
    const overview = docs.slice(0, docs.indexOf("## Endpoints"));
    expect(overview).toContain("No conversation origination");
    expect(overview).toContain("POST /v1/conversations");
    expect(overview).toContain("WeChat does not support upstream history");
  });
});
