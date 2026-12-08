import { b64urlEncode, LIFECYCLE_TYP, EVT } from "@meowerse/auth-shared";

/** Shared by the node and workers lifecycle tests: a real ES256 issuer (signed tokens + JWKS) and token builders. */
export const ISS = "https://auth.test";
export const CID = "mw_recv";
const enc = new TextEncoder();
let seq = 0;
export const jti = (): string => "evt_" + (++seq).toString(16).padStart(32, "0");

export async function makeIssuer(kid = "k1") {
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid, alg: "ES256", use: "sig" } as JsonWebKey;
  const sign = async (header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> => {
    const input = `${b64urlEncode(enc.encode(JSON.stringify({ alg: "ES256", kid, ...header })))}.${b64urlEncode(enc.encode(JSON.stringify(payload)))}`;
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, enc.encode(input)));
    return `${input}.${b64urlEncode(sig)}`;
  };
  const base = (nowS: number, o: { jti?: string; toe?: number }) => ({ iss: ISS, aud: CID, iat: nowS, exp: nowS + 120, jti: o.jti ?? jti(), toe: o.toe ?? nowS });
  return {
    jwks: { keys: [jwk] },
    logout: (sub: string, nowS: number, o: { jti?: string; toe?: number } = {}) =>
      sign({ typ: LIFECYCLE_TYP.LOGOUT }, { ...base(nowS, o), sub, events: { [EVT.BCL]: {} } }),
    purge: (sub: string, nowS: number, o: { jti?: string; toe?: number } = {}) =>
      sign({ typ: LIFECYCLE_TYP.SET }, { ...base(nowS, o), sub_id: { format: "iss_sub", iss: ISS, sub }, events: { [EVT.PURGED]: {} } }),
    verify: (nowS: number, state = "s".repeat(43)) =>
      sign({ typ: LIFECYCLE_TYP.SET }, { ...base(nowS, {}), sub_id: { format: "opaque", id: CID }, events: { [EVT.VERIFY]: { state } } }),
    sign,
  };
}

export const logoutReq = (token: string, init: RequestInit = {}) =>
  new Request("https://meowsenger.test/oidc/backchannel-logout", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "logout_token=" + encodeURIComponent(token), ...init });
export const eventReq = (token: string, init: RequestInit = {}) =>
  new Request("https://meowsenger.test/oidc/security-events", { method: "POST", headers: { "content-type": "application/secevent+jwt" }, body: token, ...init });

/** Deterministic PRNG (mulberry32) for the interleaving / fault tests. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
