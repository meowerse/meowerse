import { serviceFor } from "./lifecycle-policy";
import { CATALOG } from "@meowerse/auth-shared";
import { hashPassword, sha256Hex } from "./crypto";
import { randomId } from "./security";
import { accountPresent, guardedInsert, type Guard, type Stmt } from "./codeguard";
import type { DbClient } from "./types";
import { journalStmt } from "./journal";

const CLIENT_TYPES = new Set(["public", "confidential"]);
const NAME_RE = /^[a-z0-9][a-z0-9-]{2,39}$/; // stable key for IaC upsert

/** A registerable redirect_uri: https anywhere, or http only for literal loopback. No fragment/wildcard. */
export function isRegisterableRedirect(uri: string): boolean {
  if (typeof uri !== "string" || uri.includes("#") || uri.includes("*") || /\s/.test(uri)) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "[::1]")) return true;
  return false;
}

/**
 * Names reserved for the first-party apps. The consent screen shows a client's display name, so a third-party
 * client must not be able to present itself as "Meowsenger"/"Meowerse" (phishing the consent grant).
 *
 * Matching rule (isReservedBrand):
 *  0. Cf policy: format characters (\p{Cf}) are rejected outright (they only serve to split a brand into harmless
 *     tokens), EXCEPT ZWJ/ZWNJ (emoji sequences, Persian) and the bidi marks U+200E/U+200F/U+061C (RTL text); those
 *     exempt ones are stripped for matching. The value is NFKD-normalised and its default-ignorable code points
 *     removed BEFORE anything else.
 *  1. Lowercase, then split into tokens at anything that is not a letter, digit, combining mark or one of the
 *     leetspeak symbols (@ $ ! |): spaces, hyphens, dots, underscores separate tokens.
 *  2. Fold each token to a Latin skeleton: NFKD (full-width/compat forms), combining marks dropped, common
 *     Cyrillic/Greek lookalikes and leetspeak digits/symbols (0 1 3 4 5 7 @ $ ! |) mapped to Latin. A token that
 *     is ALSO written with Latin letters has every remaining non-ASCII letter turned into a wildcard "?", EXCEPT
 *     letters of real-language scripts (Han, kana, Hangul, Thai, Lao, Khmer, Myanmar, Tibetan, Indic, Arabic,
 *     Hebrew), which are dropped. A hit may contain at most 3 wildcard positions for brands of >= 8 letters, else 2.
 *     Small capitals and common Latin lookalikes (o-slash, alpha, l-tilde, open-o, ...) are mapped directly.
 *     Letters of other scripts in a token with no Latin at all are dropped. Two variants are tried per token: as folded, and with "rn"->"m", "vv"->"w".
 *  3. Concatenate the tokens' skeletons and look for a reserved brand. A hit counts ONLY if it lies inside a
 *     single token ("meowerseapp", "my-meowerse"), or spans several tokens that it covers completely, from the
 *     first token's start to the last token's end ("Meow senger", "sun-meow", "m e o w s e n g e r"). A hit that
 *     starts or ends in the MIDDLE of a token it merely straddles is ignored, so "Meowers Events"
 *     (meowers|events -> "meowerse" straddles "events") and bilingual names like "\u041c\u043e\u0439 Blog" are allowed.
 * Exempt: the system account, accounts listed in BRAND_OWNER_ACCOUNT_IDS, and edits that leave an existing row's
 * name / display name exactly as it already is.
 */
const RESERVED_BRANDS = ["meowsenger", "meowerse", "moonmeow", "sunmeow", "alxnko"];
const CONFUSABLES: Record<string, string> = {
  // Cyrillic
  "а": "a", "в": "b", "е": "e", "ё": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x",
  "і": "i", "ј": "j", "ѕ": "s", "ӏ": "l", "ѡ": "w", "ԁ": "d", "ԛ": "q", "ɡ": "g",
  // Greek
  "α": "a", "β": "b", "ε": "e", "η": "n", "ι": "i", "κ": "k", "μ": "u", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x", "ω": "w", "ϲ": "c",
  // Latin-script lookalikes NFKD leaves alone, and small capitals
  "\u0251": "a", "\u026b": "l", "\u0254": "o", "\u00f8": "o", "\u027c": "r", "\u0269": "i",
  "\u1d00": "a", "\u0299": "b", "\u1d04": "c", "\u1d05": "d", "\u1d07": "e", "\ua730": "f", "\u0262": "g", "\u029c": "h", "\u026a": "i", "\u1d0a": "j", "\u1d0b": "k", "\u029f": "l", "\u1d0d": "m", "\u0274": "n", "\u1d0f": "o", "\u1d18": "p", "\u0280": "r", "\ua731": "s", "\u1d1b": "t", "\u1d1c": "u", "\u1d20": "v", "\u1d21": "w", "\u028f": "y", "\u1d22": "z",
  // leetspeak / symbols
  "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s", "!": "i", "|": "l",
};
// Letters of real-language scripts are DROPPED (never wildcarded) so ordinary "Meow<katakana>" / Arabic / Hebrew
// names are not mistaken for spoofs. Every OTHER non-ASCII letter in a token that has Latin letters (Armenian,
// Cyrillic, Greek, Lisu, Canadian Aboriginal, Cherokee, Coptic, Georgian, odd Latin-script letters, ...) is a
// potential lookalike and becomes a wildcard.
const REAL_LANGUAGE_LETTER = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Arabic}\p{Script=Hebrew}]$/u;
// wildcard positions allowed inside one brand hit: 3 for brands of >= 8 letters, else 2
const maxWildcards = (brand: string) => (brand.length >= 8 ? 3 : 2);
const BRAND_TOKEN_SPLIT = /[^\p{L}\p{N}\p{M}@$!|]+/u;

/** Latin skeleton of one token; lookalike-script letters (outside a-z) become "?" when Latin letters are present. */
function foldToken(token: string): string {
  let out = "";
  for (const ch of token.normalize("NFKD").replace(/\p{M}/gu, "")) out += CONFUSABLES[ch] ?? ch;
  if (/[a-z]/.test(out)) {
    let w = "";
    for (const ch of out) w += /\p{L}/u.test(ch) && !/[a-z]/.test(ch) && !REAL_LANGUAGE_LETTER.test(ch) ? "?" : ch;
    return w.replace(/[^a-z0-9?]/g, "");
  }
  return out.replace(/[^a-z0-9]/g, "");
}

function brandAt(hay: string, at: number, brand: string): boolean {
  let wild = 0;
  for (let k = 0; k < brand.length; k++) {
    const c = hay[at + k];
    if (c === "?") {
      if (++wild > maxWildcards(brand)) return false;
    } else if (c !== brand[k]) return false;
  }
  return true;
}

function hasBrand(tokens: string[]): boolean {
  const starts = new Set<number>();
  const ends = new Set<number>();
  const owner: number[] = []; // char index -> token index
  let hay = "";
  tokens.forEach((t, ti) => {
    starts.add(hay.length);
    for (let k = 0; k < t.length; k++) owner.push(ti);
    hay += t;
    ends.add(hay.length);
  });
  for (const b of RESERVED_BRANDS) {
    for (let i = 0; i + b.length <= hay.length; i++) {
      if (!brandAt(hay, i, b)) continue;
      const j = i + b.length;
      if (owner[i] === owner[j - 1] || (starts.has(i) && ends.has(j))) return true;
    }
  }
  return false;
}

export function isReservedBrand(value: string | undefined): boolean {
  if (!value) return false;
  // Format characters other than ZWJ/ZWNJ (zero-width space, soft hyphen, bidi marks, ...) have no place in a
  // client name and are used to split a brand into harmless-looking tokens: reject them outright.
  if (/(?![\u200c\u200d\u200e\u200f\u061c])\p{Cf}/u.test(value)) return true;
  // NFKD first (circled/full-width/compat letters -> Latin), then drop invisible default-ignorable code points
  // (ZWSP, soft hyphen, ZWJ, ...) so they cannot split tokens.
  value = value.normalize("NFKD").replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  // Negative-circled / negative-squared letters and regional indicators are symbols with no NFKD decomposition:
  // map them to Latin before tokenising, or they would be dropped as separators and silently remove brand letters.
  value = value.replace(/[\u{1F150}-\u{1F169}\u{1F170}-\u{1F189}\u{1F1E6}-\u{1F1FF}]/gu, (c) => {
    const cp = c.codePointAt(0)!;
    return String.fromCharCode(97 + (cp - (cp >= 0x1f1e6 ? 0x1f1e6 : cp >= 0x1f170 ? 0x1f170 : 0x1f150)));
  });
  const tokens = value.toLowerCase().split(BRAND_TOKEN_SPLIT).filter(Boolean).map(foldToken).filter(Boolean);
  if (tokens.length === 0) return false;
  return hasBrand(tokens) || hasBrand(tokens.map((t) => t.replace(/rn/g, "m").replace(/vv/g, "w")));
}
const SYSTEM_OWNER = "acct_system";

/** Parse BRAND_OWNER_ACCOUNT_IDS (comma-separated account ids; empty/unset = none). */
export function brandOwnerIds(raw: string | undefined): ReadonlySet<string> {
  return new Set((raw ?? "").split(",").map((s) => s.trim()).filter(Boolean));
}
export interface BrandOpts {
  /** Extra accounts exempt from the reserved-brand check (besides acct_system). */
  brandOwners?: ReadonlySet<string>;
}
const brandExempt = (ownerId: string, o: BrandOpts) => ownerId === SYSTEM_OWNER || (o.brandOwners?.has(ownerId) ?? false);


function normalizeScopes(scopes: string[]): string[] {
  const out = scopes.filter((s) => CATALOG.has(s));
  if (!out.includes("openid")) out.unshift("openid");
  return [...new Set(out)];
}

export interface CreateClientInput {
  ownerId: string;
  name: string;
  displayName?: string;
  clientType: string;
  redirectUris: string[];
  allowedScopes: string[];
  verifiedOnly?: boolean;
  allowOfflineAccess?: boolean;
}
export type CreateClientResult = { ok: true; clientId: string; clientSecret?: string } | { ok: false; error: string };

/** Register a new OAuth client owned by a developer (spec §8). Confidential clients get a one-time secret. */
export async function createClient(db: DbClient, i: CreateClientInput, opts: BrandOpts = {}): Promise<CreateClientResult> {
  if (!NAME_RE.test(i.name)) return { ok: false, error: "invalid_name" };
  if (!brandExempt(i.ownerId, opts) && (isReservedBrand(i.name) || isReservedBrand(i.displayName))) return { ok: false, error: "reserved_name" };
  if (!CLIENT_TYPES.has(i.clientType)) return { ok: false, error: "invalid_client_type" };
  if (!Array.isArray(i.redirectUris) || i.redirectUris.length === 0) return { ok: false, error: "redirect_uri_required" };
  for (const uri of i.redirectUris) if (!isRegisterableRedirect(uri)) return { ok: false, error: "invalid_redirect_uri" };
  const scopes = normalizeScopes(i.allowedScopes ?? []);

  const exists = await db.execute({ sql: "SELECT 1 FROM oauth_clients WHERE name = ?", args: [i.name] });
  if (exists.rows.length) return { ok: false, error: "name_taken" };

  const clientId = "mw_" + randomId(16);
  let clientSecret: string | undefined;
  let secretPhc: string | undefined;
  if (i.clientType === "confidential") {
    clientSecret = "mws_" + randomId(32);
    secretPhc = await hashPassword(clientSecret);
  }
  // ONE write transaction: the client row is guarded on its owner still existing, and the redirect
  // URIs / secret are guarded on that client row existing, so a deleted owner leaves nothing behind.
  const clientExists: Guard = { sql: "EXISTS (SELECT 1 FROM oauth_clients WHERE client_id = ?)", args: [clientId] };
  const stmts: Stmt[] = [
    guardedInsert(
      "oauth_clients",
      "client_id, name, owner_account_id, client_type, display_name, allowed_scopes, allow_offline_access, verified_only, first_party, status",
      "?, ?, ?, ?, ?, ?, ?, ?, 0, 'active'",
      [clientId, i.name, i.ownerId, i.clientType, i.displayName ?? i.name, JSON.stringify(scopes), i.allowOfflineAccess ? 1 : 0, i.verifiedOnly ? 1 : 0],
      accountPresent(i.ownerId),
    ),
  ];
  for (const uri of i.redirectUris) {
    stmts.push(guardedInsert("oauth_client_redirect_uris", "client_id, redirect_uri", "?, ?", [clientId, uri], clientExists));
  }
  if (secretPhc) stmts.push(guardedInsert("oauth_client_secrets", "client_id, secret_phc", "?, ?", [clientId, secretPhc], clientExists));
  const res = await db.batch(stmts, "write");
  if ((res[0]?.rowsAffected ?? 0) !== 1) return { ok: false, error: "account_gone" };
  return { ok: true, clientId, clientSecret };
}

export interface ClientSummary {
  clientId: string;
  name: string;
  displayName: string | null;
  clientType: string;
  allowedScopes: string[];
  verifiedOnly: boolean;
  allowOfflineAccess: boolean;
  status: string;
}

/** List a developer's (non-deleted) clients. */
export async function listClients(db: DbClient, ownerId: string): Promise<ClientSummary[]> {
  const r = await db.execute({
    sql: `SELECT client_id, name, display_name, client_type, allowed_scopes, verified_only, allow_offline_access, status
          FROM oauth_clients WHERE owner_account_id = ? AND deleted_at IS NULL ORDER BY created_at DESC`,
    args: [ownerId],
  });
  return r.rows.map((row) => ({
    clientId: String(row.client_id),
    name: String(row.name),
    displayName: row.display_name == null ? null : String(row.display_name),
    clientType: String(row.client_type),
    allowedScopes: safeArray(row.allowed_scopes),
    verifiedOnly: Number(row.verified_only) === 1,
    allowOfflineAccess: Number(row.allow_offline_access) === 1,
    status: String(row.status),
  }));
}

function safeArray(v: unknown): string[] {
  try {
    const a = JSON.parse(String(v));
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}

/** Soft-delete a client (owner-scoped) and cascade-revoke its grants. Returns false if not owned/found. */
export async function deleteClient(db: DbClient, ownerId: string, clientId: string, now: number = Math.floor(Date.now() / 1000)): Promise<boolean> {
  // ONE atomic batch (was three executes). The record directly follows the CAS (changes() = 1); the cascade is guarded by ownership.
  const owned = "client_id = ? AND owner_account_id = ? AND deleted_at IS NOT NULL";
  const res = await db.batch([
    {
      sql: "UPDATE oauth_clients SET status = 'disabled', deleted_at = datetime('now') WHERE client_id = ? AND owner_account_id = ? AND deleted_at IS NULL",
      args: [clientId, ownerId],
    },
    journalStmt("client_deleted", { c: clientId }, now, { sql: "changes() = 1", args: [] }),
    { sql: `DELETE FROM consents WHERE client_id IN (SELECT client_id FROM oauth_clients WHERE ${owned})`, args: [clientId, ownerId] },
    { sql: `UPDATE access_tokens SET revoked_at = datetime('now') WHERE client_id IN (SELECT client_id FROM oauth_clients WHERE ${owned})`, args: [clientId, ownerId] },
  ], "write");
  return (res[0]?.rowsAffected ?? 0) === 1;
}

// Replace callbacks inside the same write transaction as the metadata. A concurrent
// deletion or credential revocation must never see a temporary empty callback list.
function replaceRedirects(clientId: string, ownerId: string, uris: string[]): Stmt[] {
  const owned = "SELECT client_id FROM oauth_clients WHERE client_id = ? AND owner_account_id = ? AND deleted_at IS NULL";
  return [
    { sql: `DELETE FROM oauth_client_redirect_uris WHERE client_id IN (${owned})`, args: [clientId, ownerId] },
    ...[...new Set(uris)].map((uri) => ({
      sql: `INSERT INTO oauth_client_redirect_uris (client_id, redirect_uri) SELECT client_id, ? FROM (${owned})`,
      args: [uri, clientId, ownerId],
    })),
  ];
}

function callbackAllowed(clientId: string, uris: string[]): boolean {
  const service = serviceFor(clientId);
  return !service || (uris.length === 1 && uris[0] === service.callback);
}

/** Edit an existing owned client: redirect URIs, scopes, verified-only, display name (spec R15). */
export async function updateClient(
  db: DbClient,
  ownerId: string,
  i: { clientId: string; redirectUris?: string[]; allowedScopes?: string[]; verifiedOnly?: boolean; allowOfflineAccess?: boolean; displayName?: string },
  opts: BrandOpts = {},
): Promise<{ ok: boolean; error?: string }> {
  const own = await db.execute({
    sql: "SELECT 1 FROM oauth_clients WHERE client_id = ? AND owner_account_id = ? AND deleted_at IS NULL",
    args: [i.clientId, ownerId],
  });
  if (!own.rows.length) return { ok: false, error: "not_found" };
  if (!brandExempt(ownerId, opts) && isReservedBrand(i.displayName)) {
    // Re-sending the display name the row ALREADY has is not a new claim to a brand (dashboard edits resend it).
    const same = await db.execute({ sql: "SELECT display_name FROM oauth_clients WHERE client_id = ? AND display_name = ?", args: [i.clientId, i.displayName] });
    if (!same.rows.length) return { ok: false, error: "reserved_name" };
  }
  if (i.redirectUris) {
    if (i.redirectUris.length === 0) return { ok: false, error: "redirect_uri_required" };
    if (!callbackAllowed(i.clientId, i.redirectUris)) return { ok: false, error: "invalid_redirect_uri" };
    for (const u of i.redirectUris) if (!isRegisterableRedirect(u)) return { ok: false, error: "invalid_redirect_uri" };
  }
  const scopes = i.allowedScopes ? normalizeScopes(i.allowedScopes) : undefined;
  const metadata: Stmt = {
    sql: `UPDATE oauth_clients SET
            allowed_scopes = COALESCE(?, allowed_scopes),
            verified_only = COALESCE(?, verified_only),
            allow_offline_access = COALESCE(?, allow_offline_access),
            display_name = COALESCE(?, display_name),
            updated_at = datetime('now')
          WHERE client_id = ? AND owner_account_id = ? AND deleted_at IS NULL`,
    args: [
      scopes ? JSON.stringify(scopes) : null,
      i.verifiedOnly === undefined ? null : i.verifiedOnly ? 1 : 0,
      i.allowOfflineAccess === undefined ? null : i.allowOfflineAccess ? 1 : 0,
      i.displayName ?? null,
      i.clientId,
      ownerId,
    ],
  };
  const redirects = i.redirectUris ? replaceRedirects(i.clientId, ownerId, i.redirectUris) : [];
  await db.batch([metadata, ...redirects], "write");
  return { ok: true };
}

/** Rotate a confidential client's secret (owner-scoped). Returns the new one-time secret. */
export async function rotateSecret(db: DbClient, ownerId: string, clientId: string): Promise<{ ok: boolean; clientSecret?: string }> {
  const r = await db.execute({
    sql: "SELECT client_type FROM oauth_clients WHERE client_id = ? AND owner_account_id = ? AND deleted_at IS NULL",
    args: [clientId, ownerId],
  });
  const row = r.rows[0];
  if (!row || String(row.client_type) !== "confidential") return { ok: false };
  const secret = "mws_" + randomId(32);
  const ins = guardedInsert(
    "oauth_client_secrets",
    "client_id, secret_phc",
    "?, ?",
    [clientId, await hashPassword(secret)],
    { sql: "EXISTS (SELECT 1 FROM oauth_clients c JOIN accounts a ON a.id = c.owner_account_id WHERE c.client_id = ? AND c.owner_account_id = ?)", args: [clientId, ownerId] },
  );
  if ((await db.execute(ins)).rowsAffected !== 1) return { ok: false };
  return { ok: true, clientSecret: secret };
}

/** Management API scopes. Least privilege: a token can only provision/update its owner's clients, never read accounts or mint OIDC tokens. */
export const MANAGEMENT_SCOPES = ["clients:write"] as const;
export type ManagementScope = (typeof MANAGEMENT_SCOPES)[number];
export const DEFAULT_MANAGEMENT_SCOPES: readonly ManagementScope[] = ["clients:write"];
export const MANAGEMENT_TOKEN_TTL_DAYS = [30, 90, 180, 365] as const;
export type ManagementTokenTtlDays = (typeof MANAGEMENT_TOKEN_TTL_DAYS)[number];
export const DEFAULT_MANAGEMENT_TOKEN_TTL_DAYS: ManagementTokenTtlDays = 30;
export const MANAGEMENT_TOKEN_LAST_USED_UPDATE_SEC = 300;
export const MANAGEMENT_TOKEN_NAME_MAX = 60;
export const DEFAULT_MANAGEMENT_TOKEN_NAME = "management token";

export interface ManagementTokenSummary {
  id: string;
  name: string;
  createdAt: string | null;
  /** Unix seconds; null only for a legacy (pre-expiry) token, explicitly flagged. */
  expiresAt: number | null;
  legacy: boolean;
  scopes: string[];
  lastUsedAt: number | null;
}

export interface ManagementPrincipal {
  ownerId: string;
  scopes: string[];
  tokenHash: string;
}

const MGMT_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u;
const MGMT_NAME_SECRET_RE = /(?:^|[^A-Za-z0-9])(?:mgmt|mws|mw|rt|code|acct|sess)_[A-Za-z0-9_-]{6,}|eyJ[A-Za-z0-9_-]{4,}\.|[A-Za-z0-9_-]{40,}/i;

/** Validate a human-readable token name and reject pasted credentials / opaque secret-shaped text. */
export function normalizeManagementTokenName(raw: unknown): { ok: true; name: string } | { ok: false; error: "invalid_name" } {
  if (typeof raw !== "string") return { ok: false, error: "invalid_name" };
  const name = raw.trim();
  if (name.length < 1 || name.length > MANAGEMENT_TOKEN_NAME_MAX || !MGMT_NAME_RE.test(name) || MGMT_NAME_SECRET_RE.test(name)) {
    return { ok: false, error: "invalid_name" };
  }
  return { ok: true, name };
}

export function parseManagementTokenTtlDays(raw: unknown): ManagementTokenTtlDays | null {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_MANAGEMENT_TOKEN_TTL_DAYS;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return (MANAGEMENT_TOKEN_TTL_DAYS as readonly number[]).includes(n) ? (n as ManagementTokenTtlDays) : null;
}

export function normalizeManagementScopes(raw: unknown): { ok: true; scopes: string[] } | { ok: false; error: "invalid_scope" } {
  if (raw === undefined || raw === null) return { ok: true, scopes: [...DEFAULT_MANAGEMENT_SCOPES] };
  const list = Array.isArray(raw)
    ? raw.map((v) => (typeof v === "string" ? v.trim() : ""))
    : typeof raw === "string"
      ? raw.trim().split(/[\s,]+/).filter(Boolean)
      : [];
  if (list.length === 0) return { ok: false, error: "invalid_scope" };
  const allowed = new Set<string>(MANAGEMENT_SCOPES);
  const seen = new Set<string>();
  for (const s of list) {
    if (!allowed.has(s)) return { ok: false, error: "invalid_scope" };
    seen.add(s);
  }
  return { ok: true, scopes: MANAGEMENT_SCOPES.filter((s) => seen.has(s)) };
}

function parseStoredScopes(raw: unknown): string[] {
  if (raw == null || raw === "") return [...DEFAULT_MANAGEMENT_SCOPES];
  try {
    const parsed = JSON.parse(String(raw)) as unknown;
    if (!Array.isArray(parsed)) return [];
    const allowed = new Set<string>(MANAGEMENT_SCOPES);
    return [...new Set(parsed.filter((s): s is string => typeof s === "string" && allowed.has(s)))];
  } catch {
    return [];
  }
}

function isoFromSqlite(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v);
  const ms = Date.parse(s.includes("T") ? s : s.replace(" ", "T") + "Z");
  return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
}

export interface CreateManagementTokenInput {
  name?: string;
  expiresInDays?: number | string;
  scopes?: string[] | string;
  now?: number;
}
export type CreateManagementTokenResult =
  | { ok: true; token: string; tokenInfo: ManagementTokenSummary }
  | { ok: false; error: "invalid_name" | "invalid_expiry" | "invalid_scope" | "account_gone" };

/** Create an owner-scoped management PAT. The secret is returned once; only its SHA-256 is stored. */
export async function createManagementTokenRecord(db: DbClient, ownerId: string, input: CreateManagementTokenInput = {}): Promise<CreateManagementTokenResult> {
  const rawName = input.name === undefined ? DEFAULT_MANAGEMENT_TOKEN_NAME : input.name;
  const nameCheck = normalizeManagementTokenName(rawName);
  if (!nameCheck.ok) return nameCheck;
  const days = parseManagementTokenTtlDays(input.expiresInDays);
  if (days === null) return { ok: false, error: "invalid_expiry" };
  const scopeCheck = normalizeManagementScopes(input.scopes);
  if (!scopeCheck.ok) return scopeCheck;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const token = "mgmt_" + randomId(32);
  const tokenHash = await sha256Hex(token);
  const id = "mt_" + randomId(12);
  const expiresAt = now + days * 86400;
  const scopes = scopeCheck.scopes;
  const st = guardedInsert(
    "management_tokens",
    "id, token_hash, owner_account_id, label, scopes, expires_at, last_used_at, created_at",
    "?, ?, ?, ?, ?, ?, NULL, datetime(?, 'unixepoch')",
    [id, tokenHash, ownerId, nameCheck.name, JSON.stringify(scopes), expiresAt, now],
    accountPresent(ownerId),
  );
  const r = await db.execute(st);
  if (r.rowsAffected !== 1) return { ok: false, error: "account_gone" }; // null account: owner no longer exists
  return {
    ok: true,
    token,
    tokenInfo: { id, name: nameCheck.name, createdAt: new Date(now * 1000).toISOString(), expiresAt, legacy: false, scopes, lastUsedAt: null },
  };
}

/** Legacy convenience wrapper retained for existing callers/tests; returns only the one-time secret. */
export async function createManagementToken(
  db: DbClient,
  ownerId: string,
  label?: string,
  opts: { expiresInDays?: number | string; scopes?: string[] | string; now?: number } = {},
): Promise<string | null> {
  const r = await createManagementTokenRecord(db, ownerId, { name: label, ...opts });
  return r.ok ? r.token : null;
}

/** List active (unrevoked, unexpired) management tokens for an owner, without secrets or hashes. */
export async function listManagementTokens(db: DbClient, ownerId: string, now: number = Math.floor(Date.now() / 1000)): Promise<ManagementTokenSummary[]> {
  const r = await db.execute({
    sql: `SELECT id, label, created_at, expires_at, last_used_at, scopes
          FROM management_tokens
          WHERE owner_account_id = ? AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > ?)
          ORDER BY created_at DESC, id DESC`,
    args: [ownerId, now],
  });
  return r.rows.map((row) => {
    const expiresRaw = row.expires_at;
    const label = row.label == null ? "" : String(row.label).trim();
    return {
      id: row.id == null ? "" : String(row.id),
      name: label || DEFAULT_MANAGEMENT_TOKEN_NAME,
      createdAt: isoFromSqlite(row.created_at),
      expiresAt: expiresRaw == null ? null : Number(expiresRaw),
      legacy: expiresRaw == null,
      scopes: parseStoredScopes(row.scopes),
      lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
    };
  });
}

/** Revoke one owned management token by its public id. */
export async function revokeManagementToken(db: DbClient, ownerId: string, id: string): Promise<boolean> {
  if (!id) return false;
  const r = await db.execute({
    sql: "UPDATE management_tokens SET revoked_at = datetime('now') WHERE id = ? AND owner_account_id = ? AND revoked_at IS NULL",
    args: [id, ownerId],
  });
  return (r.rowsAffected ?? 0) === 1;
}

/** Revoke every unrevoked management token for an owner; returns the number revoked. */
export async function revokeAllManagementTokens(db: DbClient, ownerId: string): Promise<number> {
  const r = await db.execute({
    sql: "UPDATE management_tokens SET revoked_at = datetime('now') WHERE owner_account_id = ? AND revoked_at IS NULL",
    args: [ownerId],
  });
  return r.rowsAffected ?? 0;
}

/**
 * Resolve a management PAT to its owner + scopes. Unknown, revoked, expired, orphaned or missing-account tokens are
 * rejected. `last_used_at` is written at most once per MGMT_LAST_USED_UPDATE_SEC (bounded write frequency).
 */
export async function authenticateManagementToken(db: DbClient, token: string, now: number = Math.floor(Date.now() / 1000)): Promise<ManagementPrincipal | null> {
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const r = await db.execute({
    sql: `SELECT token_hash, owner_account_id, scopes, expires_at, revoked_at, last_used_at
          FROM management_tokens WHERE token_hash = ?
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > ?)
            AND EXISTS (SELECT 1 FROM accounts WHERE id = management_tokens.owner_account_id)`,
    args: [tokenHash, now],
  });
  const row = r.rows[0];
  if (!row || row.revoked_at != null) return null;
  if (row.expires_at != null && Number(row.expires_at) <= now) return null;
  const lastUsed = row.last_used_at == null ? null : Number(row.last_used_at);
  if (lastUsed === null || now - lastUsed >= MANAGEMENT_TOKEN_LAST_USED_UPDATE_SEC) {
    try {
      await db.execute({
        sql: `UPDATE management_tokens SET last_used_at = ?
              WHERE token_hash = ? AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at <= ?)`,
        args: [now, tokenHash, now - MANAGEMENT_TOKEN_LAST_USED_UPDATE_SEC],
      });
    } catch {
      console.error("mgmt_token_last_used_failed"); // metadata write failure must not break the API call
    }
  }
  return { ownerId: String(row.owner_account_id), scopes: parseStoredScopes(row.scopes), tokenHash };
}

/** Backwards-compatible owner-only resolver; use authenticateManagementToken for scope checks. */
export async function verifyManagementToken(db: DbClient, token: string, now: number = Math.floor(Date.now() / 1000)): Promise<string | null> {
  const p = await authenticateManagementToken(db, token, now);
  return p ? p.ownerId : null;
}

/**
 * Idempotent upsert-by-name for the config-as-code provisioner (spec §9). Creates
 * the client if `name` is new (returning the one-time secret for confidential),
 * else updates redirect URIs + scopes + flags in place and reports `unchanged`.
 */
export async function upsertClientByName(
  db: DbClient,
  ownerId: string,
  i: Omit<CreateClientInput, "ownerId">,
  opts: BrandOpts = {},
): Promise<{ created: boolean; unchanged: boolean; clientId: string; clientSecret?: string } | { error: string }> {
  if (!NAME_RE.test(i.name)) return { error: "invalid_name" };
  for (const uri of i.redirectUris ?? []) if (!isRegisterableRedirect(uri)) return { error: "invalid_redirect_uri" };
  const scopes = normalizeScopes(i.allowedScopes ?? []);

  const existing = await db.execute({
    sql: "SELECT client_id, owner_account_id, allowed_scopes, verified_only, allow_offline_access, display_name FROM oauth_clients WHERE name = ? AND deleted_at IS NULL",
    args: [i.name],
  });
  const row = existing.rows[0];
  if (!row) {
    // createClient applies the brand check to a genuinely new row.
    const created = await createClient(db, { ...i, ownerId }, opts);
    if (!created.ok) return { error: created.error }; // includes account_gone
    return { created: true, unchanged: false, clientId: created.clientId, clientSecret: created.clientSecret };
  }
  if (String(row.owner_account_id) !== ownerId) return { error: "not_owner" };
  // Existing row: its name is by definition unchanged, so only a CHANGED display name is a new brand claim
  // (an exact-name no-op re-provision, e.g. Meowsenger's, must keep working).
  if (!brandExempt(ownerId, opts) && isReservedBrand(i.displayName) && String(row.display_name ?? "") !== i.displayName) return { error: "reserved_name" };
  const clientId = String(row.client_id);

  const current = await db.execute({ sql: "SELECT redirect_uri FROM oauth_client_redirect_uris WHERE client_id = ?", args: [clientId] });
  const curUris = current.rows.map((x) => String(x.redirect_uri)).sort();
  const wantUris = [...(i.redirectUris ?? [])].sort();
  if (!callbackAllowed(clientId, wantUris)) return { error: "invalid_redirect_uri" };
  const sameUris = curUris.length === wantUris.length && curUris.every((u, idx) => u === wantUris[idx]);
  const sameScopes = JSON.stringify(safeArray(row.allowed_scopes)) === JSON.stringify(scopes);
  const sameFlags =
    Number(row.verified_only) === (i.verifiedOnly ? 1 : 0) &&
    Number(row.allow_offline_access) === (i.allowOfflineAccess ? 1 : 0) &&
    String(row.display_name ?? "") === (i.displayName ?? i.name);
  if (sameUris && sameScopes && sameFlags) return { created: false, unchanged: true, clientId };

  await db.batch([
    {
      sql: "UPDATE oauth_clients SET allowed_scopes = ?, verified_only = ?, allow_offline_access = ?, display_name = ?, updated_at = datetime('now') WHERE client_id = ? AND owner_account_id = ? AND deleted_at IS NULL",
      args: [JSON.stringify(scopes), i.verifiedOnly ? 1 : 0, i.allowOfflineAccess ? 1 : 0, i.displayName ?? i.name, clientId, ownerId],
    },
    ...(sameUris ? [] : replaceRedirects(clientId, ownerId, wantUris)),
  ], "write");
  return { created: false, unchanged: false, clientId };
}
