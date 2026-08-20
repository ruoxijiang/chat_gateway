import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "./scrypt.js";

describe("hashPassword / verifyPassword (T7.1)", () => {
  it("round-trips the correct password", async () => {
    const stored = await hashPassword("correct horse battery staple");
    expect(await verifyPassword("correct horse battery staple", stored)).toBe(true);
  });

  it("rejects a wrong password", async () => {
    const stored = await hashPassword("correct horse battery staple");
    expect(await verifyPassword("wrong password", stored)).toBe(false);
  });

  it("rejects when stored is null (no local password set) without throwing", async () => {
    await expect(verifyPassword("anything", null)).resolves.toBe(false);
  });

  it("two hashes of the same password are different (random salt)", async () => {
    const a = await hashPassword("same password");
    const b = await hashPassword("same password");
    expect(a).not.toBe(b);
  });

  it("stored form is self-describing (scrypt$N$r$p$salt$hash)", async () => {
    const stored = await hashPassword("x");
    expect(stored.split("$")).toHaveLength(6);
    expect(stored.startsWith("scrypt$")).toBe(true);
  });

  it("rejects a malformed/foreign stored form without throwing", async () => {
    await expect(verifyPassword("x", "not-a-real-hash")).resolves.toBe(false);
    await expect(verifyPassword("x", "bcrypt$10$abc")).resolves.toBe(false);
  });

  it("is case- and whitespace-sensitive", async () => {
    const stored = await hashPassword("Password1");
    expect(await verifyPassword("password1", stored)).toBe(false);
    expect(await verifyPassword("Password1 ", stored)).toBe(false);
  });
});
