import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { ObjectId } from "mongodb";
import { getDb } from "../../server/db.js";
import { REPORT_RETENTION_SECONDS } from "../../shared/policy.js";
import { startTestMongo, stopTestMongo } from "./setupDb.js";

function collectStages(planNode, out = []) {
  if (!planNode || typeof planNode !== "object") return out;
  if (typeof planNode.stage === "string") out.push(planNode.stage);
  if (planNode.inputStage) collectStages(planNode.inputStage, out);
  if (Array.isArray(planNode.inputStages)) {
    for (const child of planNode.inputStages) collectStages(child, out);
  }
  return out;
}

describe("MongoDB indexes, TTLs & hot query IXSCAN gate (zero COLLSCAN)", () => {
  let mongod;

  beforeAll(async () => {
    const started = await startTestMongo();
    mongod = started.mongod;
  }, 60_000);

  afterAll(async () => {
    await stopTestMongo(mongod);
  });

  it("creates every required unique index and TTL index across all 9 collections", async () => {
    const db = getDb();

    const byKey = async (col) => {
      const list = await db.collection(col).listIndexes().toArray();
      return new Map(list.map((idx) => [JSON.stringify(idx.key), idx]));
    };

    const users = await byKey("users");
    expect(users.get(JSON.stringify({ username: 1 }))?.unique).toBe(true);

    const reports = await byKey("reports");
    expect(reports.has(JSON.stringify({ cityId: 1, worldId: 1, insertedAt: -1 }))).toBe(true);
    expect(
      reports.has(JSON.stringify({ "submittedBy._id": 1, cityId: 1, worldId: 1, insertedAt: -1 })),
    ).toBe(true);
    expect(reports.get(JSON.stringify({ insertedAt: 1 }))?.expireAfterSeconds).toBe(
      REPORT_RETENTION_SECONDS,
    );
    expect(
      reports.has(JSON.stringify({ worldId: 1, "supportDetails.originPlayerId": 1 })),
    ).toBe(true);

    const cityState = await byKey("cityState");
    expect(cityState.get(JSON.stringify({ worldId: 1, cityId: 1 }))?.unique).toBe(true);
    expect(cityState.has(JSON.stringify({ worldId: 1, allianceId: 1 }))).toBe(true);
    expect(cityState.get(JSON.stringify({ lastReportedAt: 1 }))?.expireAfterSeconds).toBe(
      REPORT_RETENTION_SECONDS,
    );
    expect(
      cityState.has(JSON.stringify({ worldId: 1, "supportDetails.originPlayerId": 1 })),
    ).toBe(true);
    expect(cityState.has(JSON.stringify({ worldId: 1, "lastReportedBy._id": 1 }))).toBe(true);

    const teams = await byKey("teams");
    expect(teams.get(JSON.stringify({ worldId: 1, allianceId: 1 }))?.unique).toBe(true);

    const teamMemberships = await byKey("teamMemberships");
    expect(teamMemberships.get(JSON.stringify({ worldId: 1, userId: 1 }))?.unique).toBe(true);
    expect(teamMemberships.has(JSON.stringify({ teamId: 1, role: 1 }))).toBe(true);
    expect(teamMemberships.has(JSON.stringify({ userId: 1 }))).toBe(true);

    const teamInvites = await byKey("teamInvites");
    expect(teamInvites.get(JSON.stringify({ codeHash: 1 }))?.unique).toBe(true);
    expect(teamInvites.has(JSON.stringify({ teamId: 1, createdAt: -1 }))).toBe(true);
    expect(teamInvites.get(JSON.stringify({ expiresAt: 1 }))?.expireAfterSeconds).toBe(0);

    const players = await byKey("players");
    expect(players.get(JSON.stringify({ worldId: 1, playerId: 1 }))?.unique).toBe(true);
    const reversePlayerIdx = players.get(JSON.stringify({ worldId: 1, submittedById: 1 }));
    expect(reversePlayerIdx?.unique).toBe(true);
    expect(reversePlayerIdx?.sparse).toBe(true);
    expect(players.get(JSON.stringify({ lastReportedAt: 1 }))?.expireAfterSeconds).toBe(
      REPORT_RETENTION_SECONDS,
    );

    const suppressed = await byKey("suppressedPlayers");
    expect(suppressed.get(JSON.stringify({ worldId: 1, playerId: 1 }))?.unique).toBe(true);

    const refreshTokens = await byKey("refreshTokens");
    expect(refreshTokens.get(JSON.stringify({ tokenHash: 1 }))?.unique).toBe(true);
    const prevIdx = refreshTokens.get(JSON.stringify({ previousTokenHash: 1 }));
    expect(prevIdx?.unique).toBe(true);
    expect(prevIdx?.sparse).toBe(true);
    expect(refreshTokens.has(JSON.stringify({ userId: 1, lastUsedAt: 1 }))).toBe(true);
    expect(refreshTokens.get(JSON.stringify({ expiresAt: 1 }))?.expireAfterSeconds).toBe(0);
  });

  it("executes all hot queries via IXSCAN with zero COLLSCAN", async () => {
    const db = getDb();
    const userId = new ObjectId().toString();
    const now = new Date();

    // Seed sample docs across collections so query planner runs realistic plans
    const reportDocs = Array.from({ length: 40 }, (_, i) => ({
      scriptVersion: "0.1.0",
      worldId: "us145",
      cityId: 100 + i,
      allianceId: 77,
      troops: { sword: 100 + i },
      observedAt: now,
      insertedAt: now,
      submittedBy: {
        _id: userId,
        username: "alice",
        approvedAt: null,
        createdAt: now,
        consentedAt: now,
        consentedPolicyVersion: "2026-12-12",
      },
    }));
    await db.collection("reports").insertMany(reportDocs);

    await db.collection("cityState").insertMany(
      reportDocs.map((r) => ({
        worldId: r.worldId,
        cityId: r.cityId,
        allianceId: r.allianceId,
        troops: r.troops,
        lastObservedAt: now,
        lastReportedAt: now,
        lastReportedBy: r.submittedBy,
      })),
    );

    await db.collection("suppressedPlayers").insertMany([
      { worldId: "us145", playerId: 901, suppressedAt: now },
      { worldId: "us145", playerId: 902, suppressedAt: now },
    ]);

    const userObjectId = new ObjectId(userId);
    const sampleHash = "a".repeat(64);
    const samplePrevHash = "b".repeat(64);
    await db.collection("refreshTokens").insertMany([
      {
        userId: userObjectId,
        familyId: "fam-1",
        tokenHash: sampleHash,
        previousTokenHash: samplePrevHash,
        rotatedAt: now,
        createdAt: now,
        lastUsedAt: now,
        expiresAt: new Date(now.getTime() + 90 * 86400_000),
        maxExpiresAt: new Date(now.getTime() + 365 * 86400_000),
      },
      {
        userId: userObjectId,
        familyId: "fam-2",
        tokenHash: "c".repeat(64),
        createdAt: now,
        lastUsedAt: new Date(now.getTime() - 10_000),
        expiresAt: new Date(now.getTime() + 90 * 86400_000),
        maxExpiresAt: new Date(now.getTime() + 365 * 86400_000),
      },
    ]);

    const teamObjectId = new ObjectId();
    const sampleInviteHash = "d".repeat(64);
    await db.collection("teams").insertOne({
      _id: teamObjectId,
      worldId: "us145",
      allianceId: 77,
      name: "Grass Touchers",
      createdAt: now,
      createdBy: "admin-cli",
    });
    await db.collection("teamMemberships").insertOne({
      teamId: teamObjectId,
      worldId: "us145",
      userId: userObjectId,
      role: "leader",
      joinedAt: now,
    });
    await db.collection("teamInvites").insertOne({
      teamId: teamObjectId,
      worldId: "us145",
      codeHash: sampleInviteHash,
      codePrefix: "AbC123",
      createdByUserId: userObjectId,
      createdAt: now,
      expiresAt: new Date(now.getTime() + 7 * 86400_000),
      maxUses: 10,
      useCount: 0,
    });
    await db
      .collection("cityState")
      .updateMany({ worldId: "us145", allianceId: 77 }, { $set: { teamId: teamObjectId } });

    const cutoff = new Date(now.getTime() - 60_000);

    const checks = [
      {
        name: "reports 60s batched $or dedup lookup",
        cursor: db.collection("reports").find({
          $or: [
            { "submittedBy._id": userId, cityId: 101, worldId: "us145", insertedAt: { $gte: cutoff } },
            { "submittedBy._id": userId, cityId: 102, worldId: "us145", insertedAt: { $gte: cutoff } },
          ],
        }),
      },
      {
        name: "GET /api/reports/last lookup",
        cursor: db
          .collection("reports")
          .find({ cityId: 101, worldId: "us145", "submittedBy._id": userId })
          .sort({ insertedAt: -1 })
          .limit(1),
      },
      {
        name: "cityState alliance query",
        cursor: db.collection("cityState").find({ worldId: "us145", allianceId: 77 }),
      },
      {
        name: "cityState owner-scoped city lookup",
        cursor: db
          .collection("cityState")
          .find({ cityId: 101, worldId: "us145", "lastReportedBy._id": userId }),
      },
      {
        name: "suppressedPlayers batch lookup",
        cursor: db.collection("suppressedPlayers").find({
          $or: [{ worldId: "us145", playerId: { $in: [901, 902, 903] } }],
        }),
      },
      {
        name: "refreshTokens tokenHash lookup",
        cursor: db.collection("refreshTokens").find({ tokenHash: sampleHash }),
      },
      {
        name: "refreshTokens previousTokenHash lookup",
        cursor: db.collection("refreshTokens").find({ previousTokenHash: samplePrevHash }),
      },
      {
        name: "refreshTokens per-user cap/eviction lookup",
        cursor: db
          .collection("refreshTokens")
          .find({ userId: userObjectId })
          .sort({ lastUsedAt: -1 }),
      },
      {
        name: "POST /api/reports/cityStates batch lookup (own_only)",
        cursor: db.collection("cityState").find({
          worldId: "us145",
          cityId: { $in: [100, 101, 102, 103, 104] },
          "lastReportedBy._id": userId,
        }),
      },
      {
        name: "POST /api/reports/cityStates batch lookup (team_leader)",
        cursor: db.collection("cityState").find({
          worldId: "us145",
          cityId: { $in: [100, 101, 102, 103, 104] },
          $or: [
            { "lastReportedBy._id": userId },
            { teamId: teamObjectId, allianceId: 77 },
          ],
        }),
      },
      {
        name: "cityState join backfill lookup",
        cursor: db.collection("cityState").find({
          worldId: "us145",
          "lastReportedBy._id": userId,
          allianceId: 77,
        }),
      },
      {
        name: "teams worldId+allianceId lookup",
        cursor: db.collection("teams").find({ worldId: "us145", allianceId: 77 }),
      },
      {
        name: "teamMemberships worldId+userId lookup",
        cursor: db.collection("teamMemberships").find({ worldId: "us145", userId: userObjectId }),
      },
      {
        name: "teamMemberships teamId+role leader check",
        cursor: db
          .collection("teamMemberships")
          .find({ teamId: teamObjectId, role: "leader", userId: userObjectId }),
      },
      {
        name: "teamMemberships userId lookup",
        cursor: db.collection("teamMemberships").find({ userId: userObjectId }),
      },
      {
        name: "teamInvites codeHash lookup",
        cursor: db.collection("teamInvites").find({ codeHash: sampleInviteHash }),
      },
      {
        name: "teamInvites teamId newest-first listing",
        cursor: db.collection("teamInvites").find({ teamId: teamObjectId }).sort({ createdAt: -1 }),
      },
    ];

    for (const check of checks) {
      const explained = await check.cursor.explain("executionStats");
      const stages = collectStages(explained.queryPlanner?.winningPlan);
      expect(
        stages.some((s) => s === "IXSCAN" || s === "EXPRESS_IXSCAN"),
        `${check.name} should use IXSCAN/EXPRESS_IXSCAN (got ${JSON.stringify(stages)})`,
      ).toBe(true);
      expect(stages, `${check.name} must not COLLSCAN`).not.toContain("COLLSCAN");
    }
  });
});
