import type { DbClient } from "./types";
import { json, readCookies } from "./security";
import { getSession, localLogout, clearCookie, SESSION_COOKIE } from "./session";
import { getUser } from "./users";
import { revokeAfterLocalLogout, sendLogoutOutbox } from "./lifecycle";
import type { Deps } from "./deps";
import type { Env } from "./types";

/** GET /api/session — whoami via the BFF cookie. */
export async function handleSession(req: Request, db: DbClient, now: number, cors: Record<string, string>): Promise<Response> {
  const sid = readCookies(req.headers.get("Cookie"))[SESSION_COOKIE];
  const noStore = { "Cache-Control": "no-store" };
  if (!sid) return json({ authenticated: false }, 200, cors, noStore);
  const s = await getSession(db, sid, now);
  if (!s) return json({ authenticated: false }, 200, cors, noStore);
  const user = await getUser(db, s.userId);
  if (!user) return json({ authenticated: false }, 200, cors, noStore);
  return json({ authenticated: true, user }, 200, cors, noStore);
}

/** POST /auth/logout — delete the session server-side + clear the cookie. */
export async function handleLogout(req: Request, db: DbClient, now: number, cors: Record<string, string>, lc?: { env: Env; deps: Deps; ctx?: { waitUntil(p: Promise<unknown>): void } }): Promise<Response> {
  const sid = readCookies(req.headers.get("Cookie"))[SESSION_COOKIE];
  // Socket closing stays receiver-gated: remember who this was so the device's passive sockets can be closed after the row is gone.
  const who = sid && lc?.env.LIFECYCLE_RECEIVER === "1" ? (await getSession(db, sid, now))?.userId : undefined;
  const reported = sid ? await localLogout(db, sid, now) : false; // always: delete + report to Auth in one batch
  if (who && lc) await revokeAfterLocalLogout(lc.env, lc.deps, who);
  // Report to Auth now, off the response path: the outbox row is the durable retry, so a failure here only waits for the cron.
  if (reported && lc?.ctx) lc.ctx.waitUntil(sendLogoutOutbox(lc.env, lc.deps).catch(() => console.log("rp_logout_report_failed inline")));
  return json({ ok: true }, 200, cors, { "Set-Cookie": clearCookie(SESSION_COOKIE) });
}
