import { describe, expect, test } from "vitest";
import { isReleasedUsername, shownName, shownUsername, isDeletedSender, DELETED_ACCOUNT } from "./userName";

describe("released username display", () => {
  test("placeholder never shown raw", () => {
    expect(isReleasedUsername("~acct_1")).toBe(true);
    expect(shownUsername("~acct_1")).toBeNull();
    expect(shownName("Alice", "~acct_1")).toBe("Alice");
    expect(shownName(null, "~acct_1")).toBe("former user");
    expect(shownName("", "~acct_1")).toBe("former user");
  });
  test("real usernames unchanged", () => {
    expect(shownUsername("alice")).toBe("alice");
    expect(shownName(null, "alice")).toBe("alice");
    expect(shownName("Al", "alice")).toBe("Al");
  });
});

describe("deleted-account sender", () => {
  test("a per-chat del_ tombstone id is a deleted account; real ids are not", () => {
    expect(isDeletedSender("del_aB3-_x9Qk2Lm")).toBe(true);
    expect(isDeletedSender("acct_abcdef123456")).toBe(false);
    expect(isDeletedSender("")).toBe(false);
    expect(isDeletedSender(null)).toBe(false);
    expect(DELETED_ACCOUNT).toBe("Deleted account");
  });
});
