// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ConsentForm from "./ConsentForm";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

function mockPending() {
  const posts: Record<string, string>[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)) as Record<string, string>);
      return json({ redirect: "https://app.test/cb?code=c&state=s" });
    }
    void url;
    return json({ client: { name: "Test App", logo: null }, scope: ["openid", "profile", "telegram"], csrf: "c1" });
  });
  return posts;
}

describe("OAuth consent approval", () => {
  it("sends only the selected scopes on allow and follows the redirect", async () => {
    const posts = mockPending();
    const loc = { href: "" };
    vi.stubGlobal("location", loc);
    render(<ConsentForm base="https://api" />);
    expect(await screen.findByRole("heading", { name: "authorize Test App" })).not.toBeNull();
    fireEvent.click(screen.getByLabelText(/your username, display name and avatar/));
    fireEvent.click(screen.getByRole("button", { name: "allow" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ decision: "allow", csrf: "c1", scopes: "openid telegram" });
    await waitFor(() => expect(loc.href).toBe("https://app.test/cb?code=c&state=s"));
  });

  it("deny sends no scopes and follows the redirect", async () => {
    const posts = mockPending();
    const loc = { href: "" };
    vi.stubGlobal("location", loc);
    render(<ConsentForm base="https://api" />);
    await screen.findByRole("heading", { name: "authorize Test App" });
    fireEvent.click(screen.getByRole("button", { name: "deny" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ decision: "deny", csrf: "c1" });
    await waitFor(() => expect(loc.href).toBe("https://app.test/cb?code=c&state=s"));
  });

  it.each(["no_session", "login_required"] as const)(
    "POST %s shows the sign-in prompt instead of a raw error code",
    async (error) => {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        if (init?.method === "POST") return json({ error });
        return json({ client: { name: "Test App", logo: null }, scope: ["openid"], csrf: "c1" });
      });
      render(<ConsentForm base="https://api" />);
      await screen.findByRole("heading", { name: "authorize Test App" });
      fireEvent.click(screen.getByRole("button", { name: "allow" }));
      expect(await screen.findByText(/please/)).not.toBeNull();
      expect(screen.getByRole("link", { name: "sign in" }).getAttribute("href")).toBe("/login");
    },
  );

  it("no pending request on load says so; expired load session links to sign in", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json({ error: "login_required" })).mockResolvedValueOnce(json({ error: "no_request" }));
    const view = render(<ConsentForm base="https://api" />);
    expect(await screen.findByRole("link", { name: "sign in" })).not.toBeNull();
    view.unmount();
    render(<ConsentForm base="https://api" />);
    expect(await screen.findByText("no pending authorization request.")).not.toBeNull();
    expect(f).toHaveBeenCalledTimes(2);
  });
});
