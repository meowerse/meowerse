// App-level "maintenance" signal: the worker's restore gate is closed (503 {"error":"restore_reconciling"}).
// A temporary, truthful unavailability: NEVER routed through sessionEnded (nobody's session ended), and
// no other 503 qualifies (those stay "can't reach meowsenger, retrying"). In-memory only; the unsent
// draft rides the sessionEnded snapshot source (captureSnapshot), never storage.
import type { RequestError } from "@meowerse/ui";

type Listener = (retryAfterMs?: number) => void;
const listeners = new Set<Listener>();
let active = false;

/** True only for the restore gate's own answer, not for any 503. */
export function isMaintenance(e: RequestError): boolean {
  return e.kind === "http" && e.status === 503 && (e.body as { error?: unknown } | null)?.error === "restore_reconciling";
}

export function notifyMaintenance(retryAfterMs?: number): void {
  active = true;
  for (const l of [...listeners]) l(retryAfterMs);
}
export function hasMaintenance(): boolean { return active; }
export function clearMaintenance(): void { active = false; }
export function subscribeMaintenance(l: Listener): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}
