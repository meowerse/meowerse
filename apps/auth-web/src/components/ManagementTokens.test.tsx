// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@meowerse/ui";
import ManagementTokens from "./ManagementTokens";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const page = () => render(<ToastProvider><ManagementTokens base="https://api" csrf="c" /></ToastProvider>);
const ACTIVE = { id: "mt_active", name: "CI deploy", createdAt: "2029-01-01T00:00:00.000Z", expiresAt: 1_900_000_000, legacy: false, scopes: ["clients:write"], lastUsedAt: null };
const LEGACY = { id: "mt_legacy", name: "old integration", createdAt: "2028-01-01T00:00:00.000Z", expiresAt: null, legacy: true, scopes: ["clients:write"], lastUsedAt: 1_800_000_000 };
const LIST = { tokens: [ACTIVE, LEGACY], scopes: ["clients:write"], expiryOptions: [30, 90, 180, 365], csrf: "c" };

describe("ManagementTokens", () => {
  it("shows a skeleton until loaded, then active tokens with expiry, scope, last-used and explicit legacy warning", async () => {
    let resolve!: (r: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>((r) => { resolve = r; }));
    page();
    expect(screen.getByRole("status", { name: "loading management tokens" })).not.toBeNull();
    expect((screen.getByRole("button", { name: "create token" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { resolve(json(LIST)); });
    expect(screen.getByText("CI deploy")).not.toBeNull();
    expect(screen.getByText("old integration")).not.toBeNull();
    expect(screen.getByText(/^expires [A-Z][a-z]{2} /)).not.toBeNull();
    expect(screen.getByText("legacy · never expires")).not.toBeNull();
    expect(screen.getByText(/legacy tokens do not expire/)).not.toBeNull();
    expect(screen.getByText(/never used/)).not.toBeNull();
    expect(screen.getByText(/last used/)).not.toBeNull();
    expect(screen.getAllByText("clients:write").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "revoke CI deploy" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "revoke old integration" })).not.toBeNull();
    expect(fetchSpy.mock.calls[0]![0]).toBe("https://api/api/dev/tokens");
    expect(fetchSpy.mock.calls[0]![1]?.credentials).toBe("include");
    expect(screen.queryByText("mgmt_")).toBeNull();
  });

  it("shows an empty state when there are no active tokens", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ tokens: [], scopes: ["clients:write"], expiryOptions: [30, 90, 180, 365] }));
    page();
    expect(await screen.findByText("no management tokens yet.")).not.toBeNull();
    expect((screen.getByRole("button", { name: "revoke all tokens" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("creates a token with its name/expiry/scope, shows the secret once with copy, and hides it on demand", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const tokenInfo = { id: "mt_new", name: "GitHub Actions", createdAt: "2029-01-01T00:00:00.000Z", expiresAt: 1_900_000_000, legacy: false, scopes: ["clients:write"], lastUsedAt: null };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (init?.method === "POST") {
        calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return json({ token: "mgmt_secret_shown_once", tokenInfo });
      }
      return json({ tokens: [], scopes: ["clients:write"], expiryOptions: [30, 90, 180, 365] });
    });
    page();
    await screen.findByText("no management tokens yet.");
    fireEvent.change(screen.getByLabelText("token name"), { target: { value: "GitHub Actions" } });
    fireEvent.click(screen.getByLabelText("90 days"));
    fireEvent.click(screen.getByRole("button", { name: "create token" }));
    expect(await screen.findByText("mgmt_secret_shown_once")).not.toBeNull();
    expect(screen.getByText(/copy this token now/)).not.toBeNull();
    expect(screen.getByRole("button", { name: "copy" })).not.toBeNull();
    expect(calls).toEqual([{ url: "https://api/api/dev/tokens", body: { csrf: "c", name: "GitHub Actions", expires_in_days: "90", scopes: "clients:write" } }]);
    expect(screen.getAllByText("GitHub Actions", { selector: "strong" })).toHaveLength(2); // once in the one-time alert, once in the list
    expect(screen.queryByText("no management tokens yet.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "hide token" }));
    expect(screen.queryByText("mgmt_secret_shown_once")).toBeNull();
    expect(screen.getByText("GitHub Actions", { selector: "strong" })).not.toBeNull(); // list row remains
  });

  it("shows validation/network errors and keeps the form usable", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "POST") return json({ error: "invalid_name" });
      return json({ tokens: [], scopes: ["clients:write"], expiryOptions: [30, 90, 180, 365] });
    });
    page();
    await screen.findByText("no management tokens yet.");
    fireEvent.change(screen.getByLabelText("token name"), { target: { value: "mgmt_secret" } });
    fireEvent.click(screen.getByRole("button", { name: "create token" }));
    expect(await screen.findByText(/must not look like a secret/)).not.toBeNull();
    expect((screen.getByRole("button", { name: "create token" }) as HTMLButtonElement).disabled).toBe(false);

    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("down"));
    fireEvent.click(screen.getByRole("button", { name: "create token" }));
    expect(await screen.findByText("can't reach the account service.")).not.toBeNull();
  });

  it("revokes one token after confirmation, owner-scoped payload and updated list", async () => {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (init?.method === "POST") { posts.push({ url: String(url), body: JSON.parse(String(init.body)) }); return json({ ok: true }); }
      return json({ tokens: [ACTIVE], scopes: ["clients:write"], expiryOptions: [30, 90, 180, 365] });
    });
    page();
    await screen.findByText("CI deploy");
    fireEvent.click(screen.getByRole("button", { name: "revoke CI deploy" }));
    expect(await screen.findByText("revoke CI deploy?")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "cancel" }));
    expect(posts).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "revoke CI deploy" }));
    fireEvent.click((await screen.findAllByRole("button", { name: "revoke token" })).at(-1)!);
    await waitFor(() => expect(screen.queryByText("CI deploy")).toBeNull());
    expect(posts).toEqual([{ url: "https://api/api/dev/tokens/revoke", body: { csrf: "c", token_id: "mt_active" } }]);
    expect(await screen.findByText("no management tokens yet.")).not.toBeNull();
  });

  it("revoke-all asks for confirmation, cancels silently and clears every token", async () => {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (init?.method === "POST") { posts.push({ url: String(url), body: JSON.parse(String(init.body)) }); return json({ ok: true, revoked: 2 }); }
      return json(LIST);
    });
    page();
    await screen.findByText("CI deploy");
    fireEvent.click(screen.getByRole("button", { name: "revoke all tokens" }));
    expect(await screen.findByText("revoke all management tokens?")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "cancel" }));
    expect(posts).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "revoke all tokens" }));
    fireEvent.click((await screen.findAllByRole("button", { name: "revoke all tokens" })).at(-1)!);
    await waitFor(() => expect(screen.queryByText("CI deploy")).toBeNull());
    expect(screen.queryByText("old integration")).toBeNull();
    expect(posts).toEqual([{ url: "https://api/api/dev/tokens/revoke-all", body: { csrf: "c" } }]);
    expect(await screen.findByText("all management tokens revoked")).not.toBeNull();
  });

  it("a failed load is retryable and a signed-out answer asks to sign in", async () => {
    let broken = true;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => broken ? json({ error: "x" }, 500) : json(LIST));
    page();
    expect(await screen.findByText("couldn't load your management tokens.")).not.toBeNull();
    broken = false;
    fireEvent.click(screen.getByRole("button", { name: "retry tokens" }));
    expect(await screen.findByText("CI deploy")).not.toBeNull();

    cleanup(); vi.restoreAllMocks();
    fetchSpy.mockRestore();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({}, 401));
    page();
    const link = await screen.findByRole("link", { name: "sign in" });
    expect(link.getAttribute("href")).toBe("/login?next=%2Faccount");
    expect(screen.queryByRole("button", { name: "create token" })).toBeNull();
  });

  it("an expired/rejected create session answer clears any shown secret and asks to sign in", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "POST") return json({ error: "no_session" }, 401);
      return json({ tokens: [], scopes: ["clients:write"], expiryOptions: [30, 90, 180, 365] });
    });
    page();
    await screen.findByText("no management tokens yet.");
    fireEvent.change(screen.getByLabelText("token name"), { target: { value: "CI" } });
    fireEvent.click(screen.getByRole("button", { name: "create token" }));
    expect(await screen.findByText(/to manage management tokens/)).not.toBeNull();
  });
});
