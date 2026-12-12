import { describe, it, expect } from "vitest";
import { ObjectId } from "mongodb";
import { ReportPayload, CityReport } from "../../shared/payload.js";
import { UserDocument } from "../../server/database/userDocument.js";
import { ReportDocument } from "../../server/database/reportDocument.js";
import { CityStateDocument } from "../../server/database/cityStateDocument.js";
import { PlayerDocument } from "../../server/database/playerDocument.js";
import { SuppressedPlayerDocument } from "../../server/database/suppressedPlayerDocument.js";

function validCityReport(overrides = {}) {
  return {
    cityId: 101,
    cityName: "Thermopylae",
    worldId: "us145",
    playerId: 500,
    playerName: "Leonidas",
    allianceId: 77,
    troops: { sword: 120, archer: 80 },
    supportTroops: { bireme: 25 },
    supportDetails: [
      {
        supportId: 77001,
        originTownId: 1661,
        originTownName: "Integrated Circuit",
        originX: 449,
        originY: 514,
        originPlayerId: 5001,
        originPlayerName: "AllyOne",
        troops: { bireme: 25 },
      },
    ],
    observedAt: "2026-12-12T12:00:00.000Z",
    ...overrides,
  };
}

describe("shared/payload & server/database schemas", () => {
  it("accepts valid single and batch ReportPayloads and coerces observedAt", () => {
    const single = ReportPayload.parse({
      scriptVersion: "0.1.0",
      reports: [validCityReport()],
    });
    expect(single.reports).toHaveLength(1);
    expect(single.reports[0].observedAt).toBeInstanceOf(Date);

    const batch = ReportPayload.parse({
      scriptVersion: "0.1.0",
      reports: [validCityReport({ cityId: 101 }), validCityReport({ cityId: 102 })],
    });
    expect(batch.reports).toHaveLength(2);
  });

  it("rejects empty reports array, negative/float troop counts, and missing cityId/worldId", () => {
    expect(
      ReportPayload.safeParse({ scriptVersion: "0.1.0", reports: [] }).success,
    ).toBe(false);

    expect(
      CityReport.safeParse(validCityReport({ troops: { sword: -1 } })).success,
    ).toBe(false);

    expect(
      CityReport.safeParse(validCityReport({ troops: { sword: 12.5 } })).success,
    ).toBe(false);

    const noCityId = validCityReport();
    delete noCityId.cityId;
    expect(CityReport.safeParse(noCityId).success).toBe(false);

    const noWorldId = validCityReport();
    delete noWorldId.worldId;
    expect(CityReport.safeParse(noWorldId).success).toBe(false);
  });

  it("strips unknown fields cleanly from payloads and database documents", () => {
    const parsed = ReportPayload.parse({
      scriptVersion: "0.1.0",
      extraTopLevel: "should-be-stripped",
      reports: [
        {
          ...validCityReport(),
          unexpectedField: "should-not-persist",
        },
      ],
    });

    expect("extraTopLevel" in parsed).toBe(false);
    expect("unexpectedField" in parsed.reports[0]).toBe(false);
  });

  it("validates all 5 server database document schemas", () => {
    const now = new Date();
    const userDoc = UserDocument.parse({
      username: "alice",
      passwordHash: "$2a$10$hash",
      createdAt: now,
    });
    expect(userDoc.consentedAt).toBeNull();
    expect(userDoc.consentedPolicyVersion).toBeNull();
    expect(userDoc.bannedSince).toBeNull();

    const submitter = {
      _id: new ObjectId().toString(),
      username: "alice",
      approvedAt: null,
      createdAt: now.toISOString(),
      consentedAt: now.toISOString(),
      consentedPolicyVersion: "2026-12-12",
    };

    const reportDoc = ReportDocument.parse({
      scriptVersion: "0.1.0",
      ...validCityReport({ observedAt: now }),
      insertedAt: now,
      submittedBy: submitter,
    });
    expect(reportDoc.submittedBy.createdAt).toBeInstanceOf(Date);

    const cityState = CityStateDocument.parse({
      worldId: "us145",
      cityId: 101,
      troops: { sword: 10 },
      lastObservedAt: now,
      lastReportedAt: now,
      lastReportId: new ObjectId(),
      lastReportedBy: submitter,
    });
    expect(cityState.lastReportId).toBeInstanceOf(ObjectId);

    const player = PlayerDocument.parse({
      worldId: "us145",
      playerId: 500,
      playerName: "Leonidas",
      lastReportedAt: now,
    });
    expect(player.playerId).toBe(500);

    const suppressed = SuppressedPlayerDocument.parse({
      worldId: "us145",
      playerId: 999,
      suppressedAt: now,
    });
    expect(suppressed.worldId).toBe("us145");
  });
});
