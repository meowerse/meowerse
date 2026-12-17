import { useEffect, useRef, useState, type FormEvent } from "react";
import { Alert, Badge, Button, Code, ConfirmDialog, Field, RadioGroup, Skeleton, StatusLine, useToast } from "@meowerse/ui";
import {
  listManagementTokens,
  postManagementToken,
  revokeAllManagementTokens,
  revokeManagementToken,
  type ManagementToken,
} from "../lib/authApi";

const ROW_H = 36;
const DEFAULT_TTL_DAYS = [30, 90, 180, 365];

function formatEpoch(epoch: number): string {
  return new Date(epoch * 1000).toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" });
}

function formatIso(iso: string | null): string {
  if (!iso) return "unknown";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" });
}

function ttlLabel(days: number): string {
  return days === 365 ? "1 year" : `${days} days`;
}

function createErrorText(error: string | undefined): string {
  switch (error) {
    case "invalid_name":
      return "name must be 1–60 letters, numbers, spaces, dots, hyphens or underscores, and must not look like a secret.";
    case "invalid_expiry":
      return "choose a valid expiry.";
    case "invalid_scope":
      return "choose at least one valid scope.";
    case "rate_limited":
      return "too many attempts. try again later.";
    case "no_session":
      return "your session ended. reload the page and sign in again.";
    case "network":
      return "can't reach the account service.";
    default:
      return "could not create the token.";
  }
}

/** Account settings section for management personal access tokens: create, list, expiry, last-used, revoke. */
export default function ManagementTokens({ base, csrf }: { base: string; csrf: string }) {
  const toast = useToast();
  const [tokens, setTokens] = useState<ManagementToken[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [name, setName] = useState("");
  const [expiry, setExpiry] = useState(String(DEFAULT_TTL_DAYS[0]));
  const [expiryOptions, setExpiryOptions] = useState<number[]>(DEFAULT_TTL_DAYS);
  const [scopes, setScopes] = useState<string[]>(["clients:write"]);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const [newSecret, setNewSecret] = useState<{ id: string; name: string; token: string } | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "one"; token: ManagementToken } | { kind: "all" } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const seq = useRef(0);
  const loadedRef = useRef(false);
  loadedRef.current = loaded;

  function reload() {
    const mine = ++seq.current;
    setRefreshing(true);
    if (!loadedRef.current) setLoadFailed(false);
    listManagementTokens(base).then((r) => {
      if (mine !== seq.current) return;
      setRefreshing(false);
      if (r.error === "no_session") {
        setSignedOut(true);
        setLoaded(false);
        setTokens([]);
        setLoadFailed(false);
        return;
      }
      if (r.error) {
        setLoadFailed(true);
        return;
      }
      setTokens(r.tokens ?? []);
      if (r.scopes?.length) setScopes(r.scopes);
      if (r.expiryOptions?.length) {
        const opts = r.expiryOptions;
        setExpiryOptions(opts);
        setExpiry((cur) => (opts.some((d) => String(d) === cur) ? cur : String(opts[0])));
      }
      setLoaded(true);
      setLoadFailed(false);
      setSignedOut(false);
    }).catch(() => {
      if (mine === seq.current) {
        setRefreshing(false);
        setLoadFailed(true);
      }
    });
  }
  useEffect(reload, [base]);

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setFormError("");
    setBusy(true);
    let r: Awaited<ReturnType<typeof postManagementToken>>;
    try {
      r = await postManagementToken(base, csrf, name, Number(expiry), scopes);
    } catch {
      r = { error: "network" };
    } finally {
      setBusy(false);
    }
    if (r.token) {
      seq.current++; // a create wins over an older list reload still in flight
      setRefreshing(false);
      setNewSecret({ id: r.tokenInfo?.id ?? "", name: r.tokenInfo?.name ?? name.trim(), token: r.token });
      if (r.tokenInfo) setTokens((cur) => [r.tokenInfo!, ...cur.filter((t) => t.id !== r.tokenInfo!.id)]);
      else reload();
      setName("");
      setFormError("");
      toast({ message: "management token created", variant: "success" });
    } else if (r.error === "no_session") {
      setSignedOut(true);
      setLoaded(false);
      setTokens([]);
      setNewSecret(null);
    } else {
      setFormError(createErrorText(r.error));
    }
  }

  async function onRevoke() {
    if (!confirm || confirmBusy) return;
    setConfirmBusy(true);
    const action = confirm;
    let close = true;
    try {
      if (action.kind === "one") {
        const r = await revokeManagementToken(base, csrf, action.token.id);
        if (r.ok) {
          seq.current++;
          setTokens((cur) => cur.filter((t) => t.id !== action.token.id));
          if (newSecret?.id === action.token.id) setNewSecret(null);
          toast({ message: "management token revoked", variant: "success" });
        } else if (!r.error) {
          toast({ message: "that token is no longer active", variant: "error" });
          reload(); // confirm the real list instead of optimistically hiding a row
        } else if (r.error === "no_session") {
          setSignedOut(true);
          setLoaded(false);
          setTokens([]);
          setNewSecret(null);
        } else if (r.error === "rate_limited") {
          toast({ message: "too many attempts. try again later.", variant: "error" });
        } else {
          toast({ message: "could not revoke the token", variant: "error" });
          reload();
        }
      } else {
        const r = await revokeAllManagementTokens(base, csrf);
        if (r.ok) {
          seq.current++;
          setTokens([]);
          setNewSecret(null);
          toast({ message: r.revoked ? "all management tokens revoked" : "no management tokens to revoke", variant: "success" });
        } else if (r.error === "no_session") {
          setSignedOut(true);
          setLoaded(false);
          setTokens([]);
          setNewSecret(null);
        } else if (r.error === "rate_limited") {
          toast({ message: "too many attempts. try again later.", variant: "error" });
        } else {
          toast({ message: "could not revoke management tokens", variant: "error" });
          reload();
        }
      }
    } catch {
      toast({ message: action.kind === "one" ? "could not revoke the token" : "could not revoke management tokens", variant: "error" });
      close = false;
    } finally {
      setConfirmBusy(false);
      if (close) setConfirm(null);
    }
  }

  if (signedOut) return <Alert variant="error">please <a href="/login?next=%2Faccount">sign in</a> to manage management tokens.</Alert>;
  if (!loaded && loadFailed) {
    return <StatusLine state="fail" action={<Button size="sm" variant="secondary" onClick={reload} disabled={refreshing}>retry tokens</Button>}>couldn't load your management tokens.</StatusLine>;
  }

  return (
    <div className="mw-stack">
      {newSecret && (
        <div className="mw-alert mw-alert--info" role="status">
          <span className="mw-alert__body">
            <strong>{newSecret.name}</strong> created. copy this token now — it won't be shown again.
            <div style={{ marginTop: "var(--gap-sm)", overflowWrap: "anywhere" }}><Code value={newSecret.token} copy /></div>
            <div style={{ marginTop: "var(--gap-sm)" }}><Button size="sm" variant="secondary" onClick={() => setNewSecret(null)}>hide token</Button></div>
          </span>
        </div>
      )}

      {loaded && loadFailed && (
        <StatusLine state="fail" action={<Button size="sm" variant="secondary" onClick={reload} disabled={refreshing}>retry tokens</Button>}>couldn't refresh your management tokens. showing what we last loaded.</StatusLine>
      )}

      <div className="mw-stack" style={{ minHeight: ROW_H }}>
        {!loaded ? <div role="status" aria-label="loading management tokens"><Skeleton height={ROW_H} /></div> : tokens.length === 0 ? <p className="mw-muted" style={{ margin: 0, minHeight: ROW_H }}>no management tokens yet.</p> : (
          <div className="mw-stack">
            {tokens.map((t) => (
              <div key={t.id} className="mw-row">
                <span style={{ overflowWrap: "anywhere" }}>
                  <strong data-case="preserve">{t.name}</strong>{" "}
                  {t.legacy ? <Badge variant="danger">legacy · never expires</Badge> : <Badge>expires {t.expiresAt != null ? formatEpoch(t.expiresAt) : "unknown"}</Badge>}
                  <span className="mw-muted"> · scope: <code className="mono" data-case="preserve">{t.scopes.join(", ") || "none"}</code> · {t.lastUsedAt != null ? `last used ${formatEpoch(t.lastUsedAt)}` : "never used"} · created {formatIso(t.createdAt)}</span>
                  {t.legacy && <span className="mw-muted" style={{ display: "block" }}>legacy tokens do not expire. revoke it and create a new token with an expiry date when you can.</span>}
                </span>
                <Button size="sm" variant="danger" aria-label={`revoke ${t.name}`} onClick={() => setConfirm({ kind: "one", token: t })}>revoke</Button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="mw-row">
        <span className="mw-muted">expired tokens are rejected automatically. revoke a token immediately if it leaks.</span>
        <Button size="sm" variant="danger" onClick={() => setConfirm({ kind: "all" })} disabled={tokens.length === 0}>revoke all tokens</Button>
      </div>

      <form onSubmit={onCreate} className="mw-stack" style={{ borderTop: "0.5px solid var(--border)", paddingTop: "var(--gap-md)" }}>
        <Field label="token name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. github actions" hint="1–60 letters, numbers, spaces, dots, hyphens or underscores — what this token is for" maxLength={60} autoComplete="off" required />
        <RadioGroup name="mgmt-token-expiry" legend="expires after" value={expiry} onChange={setExpiry}
          options={expiryOptions.map((d) => ({ value: String(d), label: ttlLabel(d) }))} />
        <p className="mw-muted" style={{ margin: 0 }}>scope: <code className="mono" data-case="preserve">{scopes.join(", ")}</code> — can only provision or update apps you own.</p>
        {formError && <Alert variant="error">{formError}</Alert>}
        <Button variant="primary" type="submit" loading={busy} disabled={!loaded || signedOut}>create token</Button>
      </form>

      <ConfirmDialog open={confirm?.kind === "one"} onCancel={() => setConfirm(null)} onConfirm={onRevoke}
        title={confirm?.kind === "one" ? `revoke ${confirm.token.name}?` : "revoke token?"}
        description="any automation using this token will stop working immediately. this cannot be undone."
        confirmLabel="revoke token" variant="danger" loading={confirmBusy} />
      <ConfirmDialog open={confirm?.kind === "all"} onCancel={() => setConfirm(null)} onConfirm={onRevoke}
        title="revoke all management tokens?"
        description="every management token for this account stops working immediately. any automation using them will fail until you create and configure new tokens."
        confirmLabel="revoke all tokens" variant="danger" loading={confirmBusy} />
    </div>
  );
}
