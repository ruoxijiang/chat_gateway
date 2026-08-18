// The on-disk shape of clients.credential_blob / attachments.platform_ref_blob
// (C1.1): a per-client data key (DEK), itself AES-256-GCM-wrapped by a
// versioned master key, plus the DEK-encrypted plaintext. Rotation (T2.6)
// only ever re-wraps wrappedDek — iv/ciphertext (the actual encrypted
// credential) never change, which is the entire efficiency point of envelope
// encryption over re-encrypting the payload on every key rotation.
//
// Stored as UTF-8 JSON bytes rather than a packed binary layout: credential
// blobs are tiny (tokens/keys, not media), so the simplicity of a
// human-inspectable format wins over the space savings of a binary one.
export interface EnvelopeBlob {
  v: 1;
  wrapIv: string; // base64, 12 bytes — IV for wrapping the DEK
  wrappedDek: string; // base64 — the DEK, AES-256-GCM-encrypted under the master key
  iv: string; // base64, 12 bytes — IV for the DEK-encrypted plaintext
  ciphertext: string; // base64 — the plaintext credential, AES-256-GCM-encrypted under the DEK
}

export function serializeEnvelope(envelope: EnvelopeBlob): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(envelope));
}

export function parseEnvelope(blob: Uint8Array): EnvelopeBlob {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(blob));
  } catch {
    throw new Error("malformed envelope blob: not valid JSON");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as Partial<EnvelopeBlob>).v !== 1 ||
    typeof (parsed as Partial<EnvelopeBlob>).wrapIv !== "string" ||
    typeof (parsed as Partial<EnvelopeBlob>).wrappedDek !== "string" ||
    typeof (parsed as Partial<EnvelopeBlob>).iv !== "string" ||
    typeof (parsed as Partial<EnvelopeBlob>).ciphertext !== "string"
  ) {
    throw new Error("malformed envelope blob: missing or invalid field");
  }
  return parsed as EnvelopeBlob;
}
