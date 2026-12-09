import { describe, expect, test } from "bun:test";
import {
  parseSubjectStatusRequest, parseSessionRevocationsRequest, killedByCheckpoint, REVOCATION_RETENTION_S, REVOKE_SKEW_S,
} from "../src/lifecycle-status";

const SUB = "acct_alice0001";
const SID = "a".repeat(64);

describe("subject-status request", () => {
  test("accepts the old shape and every new optional key", () => {
    expect(parseSubjectStatusRequest({ subs: [] })).toEqual({ subs: [] });
    expect(parseSubjectStatusRequest({ subs: [SUB], sessions: [SID], purpose: "restore", health: { open_jobs: 1, oldest_open_job_age_s: 2, parked_jobs: 1, dead_items: 2, categories: { do_call: 1 } } }))
      .toEqual({ subs: [SUB], sessions: [SID], purpose: "restore", health: { open_jobs: 1, oldest_open_job_age_s: 2, parked_jobs: 1, dead_items: 2, categories: { do_call: 1 } } });
  });
  test("rejects unknown keys, bad ids, oversize, bad purpose, bad health", () => {
    for (const bad of [
      null, [], { subs: [], x: 1 }, { subs: ["nope"] }, { subs: Array(101).fill(SUB) }, { subs: [], sessions: ["abc"] },
      { subs: [], sessions: [SID.toUpperCase()] }, { subs: [], sessions: Array(101).fill(SID) }, { subs: [], purpose: "other" },
      { subs: [], health: { open_jobs: -1, oldest_open_job_age_s: 0 } }, { subs: [], health: { open_jobs: 0, oldest_open_job_age_s: 0, extra: 1 } },
      { subs: [], health: { open_jobs: 0, oldest_open_job_age_s: 0, categories: { nope: 1 } } },
      { subs: [], health: { open_jobs: 0, oldest_open_job_age_s: 0, parked_jobs: 1.5 } },
    ]) expect(parseSubjectStatusRequest(bad)).toBeNull();
  });
});

describe("session-revocations request", () => {
  const now = 1_000_000;
  test("bounds revoked_at to [now-8d, now+60s] and needs 1..100 hex ids", () => {
    expect(parseSessionRevocationsRequest({ sessions: [SID], revoked_at: now }, now)).toEqual({ sessions: [SID], revoked_at: now });
    expect(parseSessionRevocationsRequest({ sessions: [SID], revoked_at: now - REVOCATION_RETENTION_S }, now)).not.toBeNull();
    expect(parseSessionRevocationsRequest({ sessions: [SID], revoked_at: now - REVOCATION_RETENTION_S - 1 }, now)).toBeNull();
    expect(parseSessionRevocationsRequest({ sessions: [SID], revoked_at: now + 60 }, now)).not.toBeNull();
    expect(parseSessionRevocationsRequest({ sessions: [SID], revoked_at: now + 61 }, now)).toBeNull();
    expect(parseSessionRevocationsRequest({ sessions: [], revoked_at: now }, now)).toBeNull();
    expect(parseSessionRevocationsRequest({ sessions: Array(101).fill(SID), revoked_at: now }, now)).toBeNull();
    expect(parseSessionRevocationsRequest({ sessions: [SID], revoked_at: now, x: 1 }, now)).toBeNull();
    expect(parseSessionRevocationsRequest({ sessions: [SID], revoked_at: 1.5 }, now)).toBeNull();
  });
});

test("killedByCheckpoint: toe+60 s skew boundary; no checkpoint kills nothing", () => {
  const toe = 5000;
  expect(killedByCheckpoint(toe * 1000, toe)).toBe(true);
  expect(killedByCheckpoint((toe + REVOKE_SKEW_S) * 1000, toe)).toBe(true);
  expect(killedByCheckpoint((toe + REVOKE_SKEW_S + 1) * 1000, toe)).toBe(false);
  expect(killedByCheckpoint(0, undefined)).toBe(false);
});
