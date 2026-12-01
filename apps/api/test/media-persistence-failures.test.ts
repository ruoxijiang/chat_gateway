import { describe, expect, it, vi } from "vitest";
import { persistMedia } from "../src/handlers/media.js";

function fixture(mode: "rpc" | "absent" | "committed" | "unknown") {
  const remove = vi.fn(async () => undefined);
  const uploadMedia = vi.fn(async () => { if (mode === "rpc") throw new Error("validation RPC failed"); return { ok: true, sizeBytes: 3, contentType: "application/pdf" }; });
  const first = vi.fn(async () => { if (mode === "unknown") throw new Error("D1 unavailable"); return mode === "committed" ? { id: "attachment", r2_key: "client/attachment" } : null; });
  const statement = { bind: (..._values: unknown[]) => statement, run: async () => { throw new Error("insert response failed"); }, first };
  const env = { MEDIA: { delete: remove }, DB: { prepare: () => statement }, CLIENT_SESSION: { idFromName: () => "do-id", get: () => ({ uploadMedia }) } } as unknown as Env;
  return { env, remove, first };
}
describe("canonical upload failure reconciliation", () => {
  it("deletes canonical bytes after a thrown validation RPC, before any attachment insert", async () => {
    const { env, remove, first } = fixture("rpc");
    await expect(persistMedia(env, "client", "attachment", 3, "application/pdf", "report.pdf")).rejects.toThrow("validation RPC failed");
    expect(remove).toHaveBeenCalledWith("client/attachment"); expect(first).not.toHaveBeenCalled();
  });
  it.each(["absent", "committed", "unknown"] as const)("reconciles %s INSERT outcome without losing committed bytes", async mode => {
    const { env, remove, first } = fixture(mode);
    await expect(persistMedia(env, "client", "attachment", 3, "application/pdf", null)).rejects.toThrow("insert response failed");
    expect(first).toHaveBeenCalledOnce(); expect(remove).toHaveBeenCalledTimes(mode === "absent" ? 1 : 0);
  });
});
