import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const lockfile = readFileSync("pnpm-lock.yaml", "utf8");

function manifests(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return manifests(path);
    return entry.name === "package.json" ? [path] : [];
  });
}

function packageLockEntry(name: string, version: string): string {
  const marker = `  '${name}@${version}':`;
  // patchedDependencies also names the exact package/version; its patch
  // digest is separate from the registry tarball's integrity in packages.
  const packagesStart = lockfile.indexOf("\npackages:\n");
  expect(packagesStart).toBeGreaterThanOrEqual(0);
  const start = lockfile.indexOf(marker, packagesStart);
  expect(start, `missing ${name}@${version} package entry`).toBeGreaterThanOrEqual(0);
  const next = lockfile.indexOf("\n  '", start + marker.length);
  return lockfile.slice(start, next === -1 ? undefined : next);
}

describe("T12.3 runtime dependency lock review", () => {
  it.each([
    ["@cloudflare/workers-oauth-provider", "0.10.3"],
    ["@modelcontextprotocol/server", "2.0.0"],
  ])("pins and integrity-hashes %s@%s", (name, version) => {
    expect(packageLockEntry(name, version)).toMatch(/resolution: \{integrity: sha512-[^}]+\}/);
  });

  it("keeps openclaw-weixin as a reference, never an installed dependency", () => {
    expect(lockfile).not.toMatch(/^\s{2}'?openclaw-weixin@/m);
    for (const path of manifests("apps").concat(manifests("packages"))) {
      expect(readFileSync(path, "utf8")).not.toContain('"openclaw-weixin"');
    }
  });
});
