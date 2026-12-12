import { describe, it, expect } from "vitest";
import { stableStringify, reportContentSignature } from "../../shared/reportDedup.js";

describe("shared/reportDedup", () => {
  it("stableStringify is invariant to object key insertion order across nested structures", () => {
    const a = {
      troops: { sword: 100, archer: 50, bireme: 20 },
      supportDetails: [
        {
          originPlayerId: 42,
          originTownId: 1001,
          troops: { pegasus: 12, bireme: 30 },
        },
      ],
    };
    const b = {
      supportDetails: [
        {
          troops: { bireme: 30, pegasus: 12 },
          originTownId: 1001,
          originPlayerId: 42,
        },
      ],
      troops: { bireme: 20, sword: 100, archer: 50 },
    };

    expect(stableStringify(a)).toBe(stableStringify(b));
  });

  it("reportContentSignature ignores cityName, allianceId, playerName, and observedAt", () => {
    const reportA = {
      cityId: 101,
      cityName: "Old City Name",
      worldId: "us145",
      allianceId: 10,
      observedAt: new Date("2026-12-01T00:00:00Z"),
      troops: { sword: 100, archer: 50 },
      supportTroops: { bireme: 40 },
      supportDetails: [{ originPlayerId: 9, troops: { bireme: 40 } }],
    };
    const reportB = {
      cityId: 101,
      cityName: "Renamed City",
      worldId: "us145",
      allianceId: 99,
      observedAt: new Date("2026-12-12T12:34:56Z"),
      troops: { archer: 50, sword: 100 },
      supportTroops: { bireme: 40 },
      supportDetails: [{ troops: { bireme: 40 }, originPlayerId: 9 }],
    };

    expect(reportContentSignature(reportA)).toBe(reportContentSignature(reportB));
  });

  it("normalizes omitted supportTroops/supportDetails to empty defaults", () => {
    expect(reportContentSignature({ troops: { sword: 10 } })).toBe(
      reportContentSignature({
        troops: { sword: 10 },
        supportTroops: {},
        supportDetails: [],
      }),
    );
  });

  it("distinguishes a 1-unit count difference in troops or support", () => {
    const base = {
      troops: { sword: 100, archer: 50 },
      supportTroops: { bireme: 40 },
      supportDetails: [{ originPlayerId: 9, troops: { bireme: 40 } }],
    };
    const diffNative = {
      ...base,
      troops: { sword: 101, archer: 50 },
    };
    const diffSupport = {
      ...base,
      supportTroops: { bireme: 41 },
    };
    const diffDetail = {
      ...base,
      supportDetails: [{ originPlayerId: 9, troops: { bireme: 41 } }],
    };

    const sig = reportContentSignature(base);
    expect(reportContentSignature(diffNative)).not.toBe(sig);
    expect(reportContentSignature(diffSupport)).not.toBe(sig);
    expect(reportContentSignature(diffDetail)).not.toBe(sig);
  });
});
