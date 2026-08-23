import { describe, expect, it } from "vitest";
import { runMasterKeyRotation } from "../src/master-key-rotation.js";

describe("T12.1 scheduled master-key rotation coordinator", () => {
  it("routes stale or inconsistent encrypted rows fairly to their owning DO and aggregates safe progress", async () => {
    const queries: string[] = [];
    const calls: Array<{ clientId: string; targetKeyId: string }> = [];
    const cursorWrites: string[] = [];
    const env = {
      MASTER_KEY_ROTATION_TARGET_KEY_ID: "v2",
      DB: {
        prepare(query: string) {
          queries.push(query);
          return {
            bind: (..._params: unknown[]) => ({ all: async () => ({ results: [{ id: "client-a" }, { id: "client-b" }] }) }),
          };
        },
      },
      CLIENT_SESSION: {
        getByName(clientId: string) {
          return {
            rotateEncryptedBlobs: async (input: { clientId: string; targetKeyId: string }) => {
              calls.push(input);
              return clientId === "client-a"
                ? { clientCredentialRotated: true, attachmentReferencesRotated: 2 }
                : { clientCredentialRotated: false, attachmentReferencesRotated: 1 };
            },
          };
        },
      },
      SESSIONS: {
        get: async () => "client-before-page",
        put: async (_key: string, value: string) => { cursorWrites.push(value); },
        delete: async () => undefined,
      },
    };

    await expect(runMasterKeyRotation(env as never)).resolves.toEqual({
      attemptedClients: 2,
      clientCredentialsRotated: 1,
      attachmentReferencesRotated: 3,
    });
    expect(queries[0]).toContain("attachments");
    expect(queries[0]).toContain("key_id IS NULL");
    expect(cursorWrites).toEqual(["client-b"]);
    expect(calls).toEqual([
      { clientId: "client-a", targetKeyId: "v2" },
      { clientId: "client-b", targetKeyId: "v2" },
    ]);
  });

  it("does nothing until an explicit target key ID is installed as a secret", async () => {
    const env = { DB: {}, CLIENT_SESSION: {}, SESSIONS: {} };
    await expect(runMasterKeyRotation(env as never)).resolves.toEqual({
      attemptedClients: 0,
      clientCredentialsRotated: 0,
      attachmentReferencesRotated: 0,
    });
  });
});
