/**
 * Journal record encryption (security journal, design 2026-12-10 §1.3 + Addendum 7): AES-256-GCM, random 12-byte IV per record,
 * key versioning by `kid`, and the record metadata bound as AAD so a row cannot be edited, re-labelled or re-ordered without
 * the tag failing. Pure WebCrypto: shared by the Worker (src/journal.ts) and the restore script.
 *
 * Key format: `<kid>:<base64url of 32 bytes>`. `kid` is [A-Za-z0-9_]{1,16} (it is part of the AAD, '|' and ':' are forbidden).
 */
export type JournalKind =
  | "acct_deleted" | "acct_revoked" | "password_changed" | "telegram_unlinked" | "consent_revoked" | "client_deleted" | "rp_session_revoked";
export const JOURNAL_KINDS: readonly JournalKind[] = [
  "acct_deleted", "acct_revoked", "password_changed", "telegram_unlinked", "consent_revoked", "client_deleted", "rp_session_revoked",
];

/** The immutable metadata of one record; all of it is authenticated (AAD). */
export interface RecordMeta {
  id: string;
  seq: number;
  at: number;
  kind: string;
}
export interface SealedRecord extends RecordMeta {
  kid: string;
  iv: string;
  ct: string;
}

const KID = /^[A-Za-z0-9_]{1,16}$/;

export function b64u(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64u(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("journal_bad_base64");
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export interface JournalKey {
  kid: string;
  key: CryptoKey;
}

/** Parse one `<kid>:<key>` entry. Throws a fixed-string error (never echoes key material). */
export async function parseJournalKey(spec: string): Promise<JournalKey> {
  const i = spec.indexOf(":");
  const kid = i < 0 ? "" : spec.slice(0, i);
  if (!KID.test(kid)) throw new Error("journal_key_invalid");
  let raw: Uint8Array;
  try {
    raw = unb64u(spec.slice(i + 1).trim());
  } catch {
    throw new Error("journal_key_invalid");
  }
  if (raw.length !== 32) throw new Error("journal_key_invalid");
  return { kid, key: await crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]) };
}

/** `k1:…,k2:…` (restore) -> kid -> key. Duplicate kids are refused (a rotation mistake must not pick a key silently). */
export async function parseKeyRing(specs: string): Promise<Map<string, CryptoKey>> {
  const ring = new Map<string, CryptoKey>();
  for (const part of specs.split(",").map((p) => p.trim()).filter(Boolean)) {
    const k = await parseJournalKey(part);
    if (ring.has(k.kid)) throw new Error("journal_key_duplicate_kid");
    ring.set(k.kid, k.key);
  }
  if (ring.size === 0) throw new Error("journal_key_missing");
  return ring;
}

const aad = (m: RecordMeta, kid: string): BufferSource => new TextEncoder().encode(`${m.id}|${m.seq}|${m.at}|${m.kind}|${kid}`);

export async function sealRecord(k: JournalKey, m: RecordMeta, bodyJson: string): Promise<SealedRecord> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: aad(m, k.kid) }, k.key, new TextEncoder().encode(bodyJson));
  return { ...m, kid: k.kid, iv: b64u(iv), ct: b64u(new Uint8Array(ct)) };
}

/** Decrypt + authenticate. Any failure (unknown kid, bad tag, edited metadata) throws `journal_decrypt_failed`. */
export async function openRecord(ring: Map<string, CryptoKey>, r: SealedRecord): Promise<Record<string, unknown>> {
  const key = ring.get(r.kid);
  if (!key) throw new Error("journal_decrypt_failed");
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(r.iv) as BufferSource, additionalData: aad(r, r.kid) }, key, unb64u(r.ct) as BufferSource);
    const body = JSON.parse(new TextDecoder().decode(pt)) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("shape");
    return body as Record<string, unknown>;
  } catch {
    throw new Error("journal_decrypt_failed");
  }
}
