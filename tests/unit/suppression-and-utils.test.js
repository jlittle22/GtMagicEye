import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { stripUndefined, stripSuppressedSupport } from "../../server/ingestHelpers.js";
import {
  storeSessionToken,
  consumeSessionToken,
  consumeSessionData,
  getSessionCount,
  clearAllSessions,
  MAX_SESSIONS,
  TTL_MS,
} from "../../server/loginSessions.js";

describe("server/ingestHelpers", () => {
  it("stripUndefined omits undefined while preserving 0, false, empty string, and null", () => {
    const out = stripUndefined({
      a: undefined,
      b: 0,
      c: false,
      d: "",
      e: null,
      f: "keep",
    });

    expect("a" in out).toBe(false);
    expect(out).toEqual({
      b: 0,
      c: false,
      d: "",
      e: null,
      f: "keep",
    });
  });

  it("stripSuppressedSupport removes opted-out players, subtracts troop counts, and deletes zeroed unit keys", () => {
    const doc = {
      worldId: "us145",
      cityId: 101,
      troops: { sword: 100 },
      supportTroops: { bireme: 40, pegasus: 10, sword: 30 },
      supportDetails: [
        { originPlayerId: 999, troops: { bireme: 25, pegasus: 10 } },
        { originPlayerId: 888, troops: { bireme: 15, sword: 30 } },
      ],
    };
    const suppressedByWorld = new Map([["us145", new Set([999])]]);

    const stripped = stripSuppressedSupport(doc, suppressedByWorld);
    expect(stripped.supportDetails).toEqual([
      { originPlayerId: 888, troops: { bireme: 15, sword: 30 } },
    ]);
    expect(stripped.supportTroops).toEqual({
      bireme: 15,
      sword: 30,
    });
    expect("pegasus" in stripped.supportTroops).toBe(false);
  });

  it("stripSuppressedSupport leaves non-matching worlds and non-opted-out supports intact", () => {
    const doc = {
      worldId: "us146",
      supportTroops: { bireme: 40 },
      supportDetails: [{ originPlayerId: 999, troops: { bireme: 40 } }],
    };
    const suppressedByWorld = new Map([["us145", new Set([999])]]);
    expect(stripSuppressedSupport(doc, suppressedByWorld)).toBe(doc);
  });
});

describe("server/loginSessions", () => {
  beforeEach(() => {
    clearAllSessions();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearAllSessions();
  });

  it("consumes tokens once (single-use) and expires entries after TTL_MS", () => {
    vi.useFakeTimers();
    storeSessionToken("sess-a", "jwt-a");
    expect(consumeSessionToken("sess-a")).toBe("jwt-a");
    expect(consumeSessionToken("sess-a")).toBeNull();

    storeSessionToken("sess-b", "jwt-b");
    vi.advanceTimersByTime(TTL_MS + 1);
    expect(consumeSessionToken("sess-b")).toBeNull();

    storeSessionToken("sess-c", "jwt-c", "refresh-c");
    expect(consumeSessionData("sess-c")).toEqual({ token: "jwt-c", refreshToken: "refresh-c" });
    expect(consumeSessionData("sess-c")).toBeNull();

    storeSessionToken("sess-d", "jwt-d");
    expect(consumeSessionData("sess-d")).toEqual({ token: "jwt-d" });
  });

  it("enforces bounded memory cap under 1,000+ abandoned sessions", () => {
    const total = MAX_SESSIONS + 250;
    for (let i = 0; i < total; i++) {
      storeSessionToken(`abandoned-${i}`, `tok-${i}`);
    }
    expect(getSessionCount()).toBeLessThanOrEqual(MAX_SESSIONS);
    // Oldest sessions evicted, newest retained
    expect(consumeSessionToken("abandoned-0")).toBeNull();
    expect(consumeSessionToken(`abandoned-${total - 1}`)).toBe(`tok-${total - 1}`);
  });
});
