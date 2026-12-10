import { useEffect, useRef, useState } from "react";
import type { RequestResult } from "@meowerse/ui";
import { getSession, loginUrl, type SessionUser } from "../lib/meowsengerApi";
import { listChats, type ChatSummary } from "../lib/chat";
import { clearPushError } from "../lib/pushLazy";
import { clearMaintenance, isMaintenance, notifyMaintenance, subscribeMaintenance } from "../lib/maintenance";
import { captureSnapshot, getEndedSnapshot, hasSessionEnded, notifySessionEnded, resetSessionEnded, clearSessionEndedFlag, subscribeSessionEnded } from "../lib/sessionEnded";
import { clearAll, installAuthChannel, setScope } from "../lib/store";
import Chat from "./Chat";

const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 30_000;

/** Exponential backoff with jitter: 2s, 4s, 8s … capped at 30s, +/-20% jitter. */
function retryDelay(failures: number): number {
  const base = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

/** The "session ended" banner. Focus lands on the sign-in link. When the active
 *  composer held unsent text it is handed back here (in memory only, read-only,
 *  with copy); no other chat content is shown. */
/** `onContinue` set: the same user is signed in again but a handed-back draft is still
 *  only here, so keep it visible (copy, then continue) instead of losing it on remount. */
function EndedBanner({ base, onContinue }: { base: string; onContinue?: () => void }) {
  const snap = getEndedSnapshot();
  const linkRef = useRef<HTMLAnchorElement | null>(null);
  const draftRef = useRef<HTMLTextAreaElement | null>(null);
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  const continueRef = useRef<HTMLButtonElement | null>(null);
  // Re-run when the banner switches to "signed in again": the focused sign-in link is
  // replaced by the continue button, so move focus there instead of losing it to <body>.
  useEffect(() => { (onContinue ? continueRef.current : linkRef.current)?.focus(); }, [!!onContinue]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(snap?.draft ?? "");
      setCopied("yes");
    } catch {
      // No clipboard permission: select the text so the user can copy it by hand.
      draftRef.current?.select();
      setCopied("no");
    }
  }
  return (
    <div className="mw-gate">
      <p role="alert">{onContinue ? "you're signed in again. your unsent message is below — copy it, then continue." : "your session ended. sign in again to keep going."}</p>
      {snap?.pendingSend && (
        <p className="mw-muted">a message may not have been sent — check after signing in.</p>
      )}
      {snap?.draft ? (
        <div className="mw-gate__draft">
          <label className="mw-muted" htmlFor="mw-ended-draft">your unsent message (not sent)</label>
          <textarea id="mw-ended-draft" ref={draftRef} className="mw-composer__input" readOnly rows={3} value={snap.draft} />
          <button type="button" className="mw-btn mw-btn--sm" onClick={() => { void copy(); }}>copy</button>
          {copied === "yes" && <span className="mw-muted" role="status">copied</span>}
          {copied === "no" && <span className="mw-muted" role="status">couldn't copy — the text is selected, copy it manually.</span>}
        </div>
      ) : null}
      {onContinue
        ? <button ref={continueRef} type="button" className="mw-btn mw-btn--primary" onClick={onContinue}>continue</button>
        : <a ref={linkRef} className="mw-btn mw-btn--primary" href={loginUrl(base)}>sign in</a>}
    </div>
  );
}

/** The restore gate is closed: a temporary, truthful unavailability. No duration is promised and nothing is claimed about
 *  what was or wasn't lost. The handed-back draft stays on screen (copy) until the user continues; the app rechecks by itself. */
function MaintenanceNotice({ onContinue }: { onContinue?: () => void }) {
  const snap = getEndedSnapshot();
  const headRef = useRef<HTMLHeadingElement | null>(null);
  const draftRef = useRef<HTMLTextAreaElement | null>(null);
  const continueRef = useRef<HTMLButtonElement | null>(null);
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  useEffect(() => { (onContinue ? continueRef.current : headRef.current)?.focus(); }, [!!onContinue]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(snap?.draft ?? "");
      setCopied("yes");
    } catch {
      draftRef.current?.select();
      setCopied("no");
    }
  }
  return (
    <div className="mw-gate">
      <div role="status" aria-live="polite">
        <h1 ref={headRef} tabIndex={-1} className="mw-gate__title">{onContinue ? "meowsenger is back" : "meowsenger is temporarily unavailable"}</h1>
        <p>{onContinue
          ? "copy your unsent message below, then continue."
          : "we're restoring it from a backup and re-checking every sign-in before it reopens. this page checks again by itself."}</p>
        <p className="mw-muted">changes made shortly before the outage, like new chats or members, may need to be redone, and you may need to sign in again.</p>
      </div>
      {snap?.pendingSend && <p className="mw-muted">a message may not have been sent.</p>}
      {snap?.draft ? (
        <div className="mw-gate__draft">
          <label className="mw-muted" htmlFor="mw-maint-draft">your unsent message (not sent)</label>
          <textarea id="mw-maint-draft" ref={draftRef} className="mw-composer__input" readOnly rows={3} value={snap.draft} />
          <button type="button" className="mw-btn mw-btn--sm" onClick={() => { void copy(); }}>copy</button>
          {copied === "yes" && <span className="mw-muted" role="status">copied</span>}
          {copied === "no" && <span className="mw-muted" role="status">couldn't copy — the text is selected, copy it manually.</span>}
        </div>
      ) : null}
      {onContinue && <button ref={continueRef} type="button" className="mw-btn mw-btn--primary" onClick={onContinue}>continue</button>}
    </div>
  );
}

/** The real shell's geometry with placeholder content (same grid, sidebar blocks and
 *  account dock as ChatSidebar; the log pane is empty). Purely decorative: aria-busy
 *  with one polite "loading" note and nothing announced as loaded. */
function BootSkeleton() {
  return (
    <div className="mw-chat mw-bootskel" data-open="0" aria-busy="true">
      <p className="mw-sr-only" role="status">loading meowsenger…</p>
      <aside className="mw-chat__side" aria-hidden="true">
        <div className="mw-chat__new">
          {/* Real (disabled, blank) controls so the header block has the exact real height
              at every breakpoint, incl. the mobile row layout and coarse-pointer sizes. */}
          <button type="button" className="mw-btn mw-btn--primary mw-btn--md mw-chat__newbtn mw-bootskel__ctl" disabled tabIndex={-1}>&nbsp;</button>
          <input type="search" className="mw-input mw-side__search mw-bootskel__ctl" disabled tabIndex={-1} />
        </div>
        <div className="mw-chat__list">
          <div className="mw-skel-list">
            {[0, 1, 2, 3, 4, 5, 6].map((i) => (
              <div key={i} className="mw-skelrow">
                <span className="mw-skel mw-skel--avatar" />
                <span className="mw-skelrow__body">
                  <span className="mw-skel mw-skel--line mw-skel--w60" />
                  <span className="mw-skel mw-skel--line mw-skel--w80" />
                </span>
              </div>
            ))}
          </div>
        </div>
        <div className="mw-chat__account">
          <span className="mw-chatrow__avatar"><span className="mw-avatar mw-avatar--sm mw-skel" /></span>
          <span className="mw-chat__account-info">
            <span className="mw-skel mw-skel--line mw-skel--w60" />
          </span>
        </div>
      </aside>
      <section className="mw-chat__main" aria-hidden="true">
        <div className="mw-chat__empty" />
      </section>
    </div>
  );
}

/** What AppShell hands Chat: the one session read and the list fetched in parallel with it. */
interface Boot { user: SessionUser; chats: RequestResult<ChatSummary[]> }

type Gate = "loading" | "in" | "out" | "unreachable" | "ended" | "maintenance";

const MAINT_POLL_MIN_MS = 30_000;

/** Auth gate for /app. Redirects to login ONLY on a definitive 200 {authenticated:false}
 *  (the real guard is the worker session). A network error / timeout / 5xx keeps the
 *  app in a "can't reach meowsenger, retrying" state; a 401 (here or from any later
 *  read, via the sessionEnded signal) shows a "session ended" banner with a sign-in
 *  action and unmounts the chat so no sensitive content stays in memory. */
export default function AppShell({ base }: { base: string }) {
  const [gate, setGate] = useState<Gate>(hasSessionEnded() ? "ended" : "loading");
  const [attempt, setAttempt] = useState(0);
  const [boot, setBoot] = useState<Boot | null>(null);
  const failuresRef = useRef(0);
  // The account whose data is currently held in memory (survives the gate changing, so a
  // bfcache restore can tell "same user" from "someone else signed in meanwhile").
  const heldUserRef = useRef<string | null>(null);
  const pageshowSeqRef = useRef(0);
  const [resumed, setResumed] = useState(false);
  const gateRef = useRef<Gate>(gate);
  gateRef.current = gate;

  // Once per island: wipe the store on session-ended and on another tab's logout.
  useEffect(() => { installAuthChannel(); }, []);

  useEffect(() => subscribeSessionEnded(() => { setResumed(false); clearMaintenance(); setGate("ended"); }), []);

  // Restore gate closed (a read or the socket probe saw 503 restore_reconciling). Capture the draft BEFORE the
  // state change unmounts Chat; the maintenance view then owns the poll. Never goes through sessionEnded.
  const retryAfterRef = useRef(0);
  const [recovered, setRecovered] = useState(false);
  useEffect(() => subscribeMaintenance((ms) => {
    captureSnapshot();
    retryAfterRef.current = ms ?? 0;
    setRecovered(false);
    setGate("maintenance");
  }), []);

  // While in maintenance: getSession every max(Retry-After, 30 s) + jitter, only while visible (becoming visible
  // checks at once). 200 authenticated -> re-boot (keeping a held draft until copied); 200 signed-out or 401 -> the
  // existing ended banner; anything else stays in maintenance.
  useEffect(() => {
    if (gate !== "maintenance" || recovered) return;
    let cancelled = false;
    let timer: number | undefined;
    const clear = () => { if (timer != null) { window.clearTimeout(timer); timer = undefined; } };
    let inflight = false;
    const check = () => {
      clear();
      if (inflight) return;
      inflight = true;
      void getSession(base).then((r) => {
        inflight = false;
        if (cancelled) return;
        if (r.ok && r.data.authenticated && r.data.user) {
          clearMaintenance();
          const held = heldUserRef.current;
          if (held != null && r.data.user.id !== held) {
            // A DIFFERENT account is signed in now: the previous user's draft and data must not be shown.
            clearAll();
            heldUserRef.current = null;
            setBoot(null);
            resetSessionEnded();
            clearPushError();
            setGate("loading");
            setAttempt((n) => n + 1);
          } else if (getEndedSnapshot()?.draft) setRecovered(true);
          else { setGate("loading"); setAttempt((n) => n + 1); }
        } else if ((r.ok && !r.data.authenticated) || (!r.ok && r.error.kind === "unauthorized")) {
          clearMaintenance();
          clearSessionEndedFlag(); // ended may already be raised (then 503 moved us here): notify is a no-op while set
          notifySessionEnded();
        } else {
          if (!r.ok && isMaintenance(r.error) && r.error.kind === "http") retryAfterRef.current = r.error.retryAfterMs ?? 0;
          schedule();
        }
      });
    };
    const schedule = () => {
      clear();
      if (document.visibilityState === "hidden") return;
      const base_ms = Math.max(retryAfterRef.current, MAINT_POLL_MIN_MS);
      timer = window.setTimeout(check, Math.round(base_ms * (1 + Math.random() * 0.2)));
    };
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    schedule();
    document.addEventListener("visibilitychange", onVisible);
    return () => { cancelled = true; clear(); document.removeEventListener("visibilitychange", onVisible); };
  }, [gate, recovered, base]);

  // bfcache restore: the frozen page may show a user who has since signed out or been
  // replaced. Re-check the session (same shape as auth-web's useSession pageshow).
  // Same user -> keep everything, quietly. Different user -> drop ALL in-memory
  // app state (unmounting Chat drops its chats, active chat, conversation, drafts and
  // sockets), then boot again for whoever is signed in now. A network/5xx error keeps the
  // current state: only a definitive answer changes anything. Signed out while we hold or
  // held a session raises the session-ended banner (draft kept), never a wipe/redirect.
  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      const seq = ++pageshowSeqRef.current;
      void getSession(base).then((r) => {
        if (seq !== pageshowSeqRef.current) return;
        if (!r.ok) {
          if (r.error.kind === "unauthorized") notifySessionEnded();
          return;
        }
        const nowId = r.data.authenticated ? (r.data.user?.id ?? null) : null;
        const held = heldUserRef.current;
        if (!r.data.authenticated) {
          // Definitive signed-out. If we hold (or held) a session, never wipe or
          // auto-redirect: surface the banner so the user's draft survives.
          if (held != null || gateRef.current === "ended") notifySessionEnded();
          else setGate("out");
          return;
        }
        if (nowId == null) return; // authenticated without a user: malformed, keep state
        if (held != null && nowId !== held) {
          // A DIFFERENT account is signed in now: drop everything, boot as them.
          wipeAppState();
          setGate("loading");
          setAttempt((n) => n + 1);
          return;
        }
        // Same user, or nothing held yet. Quiet while mounted; otherwise recover from
        // "ended"/"unreachable" without losing a handed-back draft or the address bar.
        if (gateRef.current === "ended" && getEndedSnapshot()?.draft) {
          // Signed in again with an unsent draft that lives only in the banner: keep it
          // on screen until the user copies it and continues (Chat can't re-seed it).
          clearSessionEndedFlag();
          setResumed(true);
          return;
        }
        if (gateRef.current === "ended" || gateRef.current === "unreachable") {
          clearSessionEndedFlag();
          setGate("loading");
          setAttempt((n) => n + 1);
        }
      });
    };
    function wipeAppState() {
      clearAll(); // the previous account's chats/messages/rosters must not survive
      heldUserRef.current = null;
      setResumed(false);
      setBoot(null);
      resetSessionEnded(); // drops the previous account's handed-back draft
      clearPushError();
      // The previous account's open chat id must not linger in the address bar.
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has("chat") || url.searchParams.has("m")) {
          url.searchParams.delete("chat");
          url.searchParams.delete("m");
          window.history.replaceState({}, "", url.pathname + url.search);
        }
      } catch { /* non-browser env */ }
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [base]);

  useEffect(() => {
    if (gate !== "loading" && gate !== "unreachable") return;
    let cancelled = false;
    let timer: number | undefined;
    const clear = () => { if (timer != null) { window.clearTimeout(timer); timer = undefined; } };
    const retryNow = () => { clear(); if (!cancelled) setAttempt((n) => n + 1); };
    // Schedule the next attempt (backoff + jitter). While the tab is hidden nothing is
    // scheduled; becoming visible again retries immediately (see onVisible).
    const schedule = () => {
      clear();
      if (document.visibilityState === "hidden") return;
      timer = window.setTimeout(retryNow, retryDelay(failuresRef.current));
    };
    const onVisible = () => { if (document.visibilityState === "visible") retryNow(); };
    const onOnline = () => retryNow();
    // Start BOTH reads now, in the same tick (no waterfall). The list is quiet on a 401
    // (a signed-out visitor must reach the redirect, not the session-ended banner) and
    // is only ever used if the session read proves an authenticated user: otherwise the
    // result is dropped on the floor, so it cannot leak into another account's view.
    const chatsP = listChats(base, { quiet: true });
    void getSession(base).then(async (r) => {
      if (cancelled) return;
      if (r.ok && r.data.authenticated && r.data.user) {
        const user = r.data.user;
        const chats = await chatsP;
        if (cancelled) return;
        if (!chats.ok && chats.error.kind === "unauthorized") {
          notifySessionEnded();
          return;
        }
        failuresRef.current = 0;
        heldUserRef.current = user.id;
        setScope(user.id); // bind the store before Chat renders (a different user wipes it)
        setBoot({ user, chats });
        setGate("in");
      } else if (r.ok && !r.data.authenticated) {
        failuresRef.current = 0;
        setGate("out");
      } else if (r.ok) {
        // 200 authenticated:true without a user: malformed, retry rather than guess.
        failuresRef.current += 1;
        setGate("unreachable");
        schedule();
      } else if (r.error.kind === "unauthorized") {
        setGate("ended");
      } else if (isMaintenance(r.error)) {
        notifyMaintenance(r.error.kind === "http" ? r.error.retryAfterMs : undefined);
      } else {
        failuresRef.current += 1;
        setGate("unreachable");
        schedule();
      }
    });
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      clear();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, attempt]);

  // Redirect side-effect belongs in an effect, not the render body.
  useEffect(() => {
    if (gate === "out") window.location.replace(loginUrl(base));
  }, [gate, base]);

  if (gate === "ended") {
    return (
      <EndedBanner
        base={base}
        onContinue={resumed ? () => { resetSessionEnded(); setResumed(false); setGate("loading"); setAttempt((n) => n + 1); } : undefined}
      />
    );
  }
  if (gate === "maintenance") {
    return <MaintenanceNotice onContinue={recovered ? () => { resetSessionEnded(); setRecovered(false); setGate("loading"); setAttempt((n) => n + 1); } : undefined} />;
  }
  if (gate === "unreachable") {
    return (
      <div className="mw-gate">
        <p role="status" aria-live="polite">can't reach meowsenger. retrying…</p>
        <button className="mw-btn mw-btn--sm" onClick={() => setAttempt((n) => n + 1)}>retry now</button>
      </div>
    );
  }
  if (gate !== "in" || !boot) return <BootSkeleton />;
  return <Chat key={boot.user.id} base={base} user={boot.user} initialChats={boot.chats} />;
}
