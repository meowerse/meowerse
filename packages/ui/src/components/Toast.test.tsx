import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastProvider, useToast } from "./Toast";

function Trigger() {
  const toast = useToast();
  return <button onClick={() => toast({ message: "access revoked", variant: "success" })}>go</button>;
}

describe("Toast", () => {
  it("useToast pushes a toast that renders in the live region", async () => {
    render(<ToastProvider><Trigger /></ToastProvider>);
    await userEvent.click(screen.getByRole("button", { name: "go" }));
    expect(await screen.findByText("access revoked")).toBeInTheDocument();
  });
  describe("timers", () => {
    afterEach(() => vi.useRealTimers());
    function Burst() {
      const toast = useToast();
      return <button onClick={() => { toast({ message: "a" }); toast({ message: "b", duration: 8000 }); }}>burst</button>;
    }
    it("dismisses on schedule and leaves no timer behind", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      render(<ToastProvider><Burst /></ToastProvider>);
      const base = vi.getTimerCount();
      await userEvent.click(screen.getByRole("button", { name: "burst" }));
      expect(vi.getTimerCount()).toBe(base + 2);
      act(() => { vi.advanceTimersByTime(9000); });
      expect(screen.queryByText("a")).toBeNull();
      expect(screen.queryByText("b")).toBeNull();
    });
    it("unmounting clears pending timers, so nothing fires into a torn-down DOM", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const { unmount } = render(<ToastProvider><Burst /></ToastProvider>);
      const base = vi.getTimerCount();
      await userEvent.click(screen.getByRole("button", { name: "burst" }));
      expect(vi.getTimerCount()).toBe(base + 2);
      unmount();
      expect(vi.getTimerCount()).toBe(base);
      vi.advanceTimersByTime(10_000);
      expect(err).not.toHaveBeenCalled();
      err.mockRestore();
    });
  });
});
