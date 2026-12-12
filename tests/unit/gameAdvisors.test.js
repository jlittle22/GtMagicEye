// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  CURATOR,
  describeAdvisorState,
  isAdvisorActive,
  watchAdvisor,
} from "../../src/gameAdvisors.js";

function resetGrepolisGlobals() {
  delete window.GameDataPremium;
  delete window.Game;
  delete window.Timestamp;
  document.body.innerHTML = "";
}

describe("src/gameAdvisors (fail-closed curator gate)", () => {
  beforeEach(() => {
    resetGrepolisGlobals();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetGrepolisGlobals();
  });

  it("fails closed (false / unknown) when all globals and DOM portraits are missing", () => {
    expect(describeAdvisorState(CURATOR)).toEqual({
      active: false,
      source: "unknown",
    });
    expect(isAdvisorActive(CURATOR)).toBe(false);
  });

  it("uses GameDataPremium.isAdvisorActivated when present (strongest source)", () => {
    window.GameDataPremium = {
      isAdvisorActivated: vi.fn((slug) => slug === "curator"),
    };

    expect(describeAdvisorState(CURATOR)).toEqual({
      active: true,
      source: "fromGameDataPremium",
    });
    expect(describeAdvisorState("captain")).toEqual({
      active: false,
      source: "fromGameDataPremium",
    });
  });

  it("falls back to legacy GameDataPremium.hasCurator() predicate", () => {
    window.GameDataPremium = {
      hasCurator: vi.fn(() => true),
    };

    expect(describeAdvisorState(CURATOR)).toEqual({
      active: true,
      source: "fromGameDataPremium",
    });
  });

  it("uses Game.premium_features and Game.premium_data against Timestamp.now() (including ms normalization)", () => {
    window.Timestamp = { now: () => 1_700_000_000 };
    window.Game = {
      premium_features: { curator: 1_700_003_600 },
    };
    expect(describeAdvisorState(CURATOR)).toEqual({
      active: true,
      source: "fromGameExpiry",
    });

    // Expired timestamp -> false
    window.Game.premium_features = { curator: 1_699_999_000 };
    expect(describeAdvisorState(CURATOR)).toEqual({
      active: false,
      source: "fromGameExpiry",
    });

    // Object shape in premium_data with ms timestamp
    window.Game = {
      premium_data: {
        curator: { expires_at: 1_700_003_600 * 1000 },
      },
    };
    expect(describeAdvisorState(CURATOR)).toEqual({
      active: true,
      source: "fromGameExpiry",
    });
  });

  it("enforces Game.premium_user === false as a hard veto even with a future expiry", () => {
    window.Timestamp = { now: () => 1_700_000_000 };
    window.Game = {
      premium_user: false,
      premium_features: { curator: 1_800_000_000 },
    };
    // Even if DOM portrait were non-passive, Game.premium_user === false vetoes before DOM fallback
    document.body.innerHTML = `<div class="advisor curator"></div>`;

    expect(describeAdvisorState(CURATOR)).toEqual({
      active: false,
      source: "fromGameExpiry",
    });
  });

  it("falls back to .advisor.curator DOM portrait class when globals are absent", () => {
    document.body.innerHTML = `<div class="advisor curator passive"></div>`;
    expect(describeAdvisorState(CURATOR)).toEqual({
      active: false,
      source: "fromAdvisorPortrait",
    });

    document.querySelector(".advisor.curator").classList.remove("passive");
    expect(describeAdvisorState(CURATOR)).toEqual({
      active: true,
      source: "fromAdvisorPortrait",
    });
  });

  it("falls through safely and fails closed when detectors throw", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    window.GameDataPremium = {
      isAdvisorActivated: () => {
        throw new Error("corrupted game client");
      },
    };

    expect(describeAdvisorState(CURATOR)).toEqual({
      active: false,
      source: "unknown",
    });

    // And falls through to valid lower-priority source when available
    document.body.innerHTML = `<div class="advisor curator"></div>`;
    expect(describeAdvisorState(CURATOR)).toEqual({
      active: true,
      source: "fromAdvisorPortrait",
    });
  });

  it("watchAdvisor transitions active -> inactive on 30s poll and stops cleanly", () => {
    vi.useFakeTimers();
    let active = true;
    window.GameDataPremium = {
      isAdvisorActivated: () => active,
    };

    const calls = [];
    const watcher = watchAdvisor((state) => calls.push(state), CURATOR);
    expect(calls).toEqual([true]);

    // Unchanged state on next poll does not re-fire onChange
    vi.advanceTimersByTime(30_000);
    expect(calls).toEqual([true]);

    // Advisor lapses -> next 30s poll fires false
    active = false;
    vi.advanceTimersByTime(30_000);
    expect(calls).toEqual([true, false]);

    // Manual recheck picks up immediate re-hire without waiting 30s
    active = true;
    watcher.recheck();
    expect(calls).toEqual([true, false, true]);

    // After stop(), timer is cleared and further flips do not fire
    watcher.stop();
    active = false;
    vi.advanceTimersByTime(60_000);
    expect(calls).toEqual([true, false, true]);
  });
});
