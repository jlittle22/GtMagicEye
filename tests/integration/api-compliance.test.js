import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import request from "supertest";
import { createApp } from "../../server/index.js";
import { getDb } from "../../server/db.js";
import { registerUser, loginUser } from "../../server/auth.js";
import {
  exportUserData,
  deleteUserData,
  exportPlayerData,
  suppressPlayer,
  unsuppressPlayer,
  purgeWorld,
  purgeInactiveUsers,
} from "../../server/privacyOps.js";
import { CURRENT_POLICY_VERSION } from "../../shared/policy.js";
import {
  startTestMongo,
  stopTestMongo,
  clearCollections,
  createConsentedUser,
  makeReport,
} from "./setupDb.js";

describe("Express + MongoDB integration: auth, consent, dedup, GDPR & security", () => {
  let mongod;
  let app;

  beforeAll(async () => {
    const started = await startTestMongo();
    mongod = started.mongod;
    app = createApp();
  }, 60_000);

  afterAll(async () => {
    await stopTestMongo(mongod);
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await clearCollections();
  });

  describe("1. Auth & Consent Fail-Closed Matrix", () => {
    it("rejects unauthenticated requests to protected endpoints with 401", async () => {
      await request(app).post("/api/reports").send({}).expect(401);
      await request(app).get("/api/reports/last?cityId=101&worldId=us145").expect(401);
      await request(app).get("/api/reports/cityState?cityId=101&worldId=us145").expect(401);
    });

    it("rejects banned users with 403 on login and on existing tokens", async () => {
      const { token } = await createConsentedUser("banned_user", "secret123");
      await getDb()
        .collection("users")
        .updateOne({ username: "banned_user" }, { $set: { bannedSince: new Date() } });

      await request(app)
        .post("/api/auth/login")
        .send({ username: "banned_user", password: "secret123" })
        .expect(403);

      // Existing JWT immediately rejected on DB check
      await request(app)
        .get("/api/reports/last?cityId=101&worldId=us145")
        .set("Authorization", `Bearer ${token}`)
        .expect(403);
    });

    it("enforces 428 consent check on every request and immediately revokes prior JWT on DELETE /api/consent", async () => {
      await registerUser("alice", "secret123");
      const loginRes = await request(app)
        .post("/api/auth/login")
        .send({ username: "alice", password: "secret123" })
        .expect(200);
      const initialToken = loginRes.body.token;

      // No consent yet -> 428 initial_consent
      const unconsented = await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${initialToken}`)
        .send({ scriptVersion: "0.1.0", reports: [makeReport()] })
        .expect(428);
      expect(unconsented.body.reason).toBe("initial_consent");
      expect(unconsented.body.policyVersion).toBe(CURRENT_POLICY_VERSION);

      // Outdated policy version -> 428 policy_updated
      await getDb()
        .collection("users")
        .updateOne(
          { username: "alice" },
          { $set: { consentedAt: new Date(), consentedPolicyVersion: "2020-01-01" } },
        );
      const outdated = await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${initialToken}`)
        .send({ scriptVersion: "0.1.0", reports: [makeReport()] })
        .expect(428);
      expect(outdated.body.reason).toBe("policy_updated");
      expect(outdated.body.policyVersion).toBe(CURRENT_POLICY_VERSION);

      // Grant consent -> returns fresh JWT, updates DB, and POST /api/reports succeeds with 204
      const consentRes = await request(app)
        .post("/api/consent")
        .set("Authorization", `Bearer ${initialToken}`)
        .expect(200);
      expect(consentRes.body.consentedPolicyVersion).toBe(CURRENT_POLICY_VERSION);
      const consentedToken = consentRes.body.token;

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${consentedToken}`)
        .send({ scriptVersion: "0.1.0", reports: [makeReport()] })
        .expect(204);

      // Withdraw consent -> reusing previously valid consentedToken IMMEDIATELY returns 428
      await request(app)
        .delete("/api/consent")
        .set("Authorization", `Bearer ${consentedToken}`)
        .expect(200);

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${consentedToken}`)
        .send({ scriptVersion: "0.1.0", reports: [makeReport({ troops: { sword: 999 } })] })
        .expect(428);
    });
  });

  describe("2. Report Ingestion, 60s Batched Dedup, Partial Upserts & Owner Scoping", () => {
    it("deduplicates unchanged content within 60s while preserving lastReportId and omitted optional fields", async () => {
      const { token } = await createConsentedUser("bob");

      // First submit with x, y, allianceId
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${token}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [makeReport({ cityId: 201, cityName: "Initial Name", x: 412, y: 533, allianceId: 88 })],
        })
        .expect(204);

      const reports1 = await getDb().collection("reports").find({ cityId: 201 }).toArray();
      expect(reports1).toHaveLength(1);
      const firstReportId = reports1[0]._id;

      const state1 = await getDb().collection("cityState").findOne({ worldId: "us145", cityId: 201 });
      expect(state1.lastReportId.equals(firstReportId)).toBe(true);
      expect(state1.x).toBe(412);
      expect(state1.y).toBe(533);
      expect(state1.allianceId).toBe(88);

      const player1 = await getDb().collection("players").findOne({ worldId: "us145", playerId: 500 });
      expect(player1).not.toBeNull();
      expect(player1.playerName).toBe("Leonidas");
      expect(player1.currentAllianceId).toBe(88);
      expect(player1.lastCityName).toBe("Initial Name");

      // Second submit within 60s: identical troops, renamed city, omitted x/y/allianceId
      const partialDup = makeReport({ cityId: 201, cityName: "Renamed City" });
      delete partialDup.x;
      delete partialDup.y;
      delete partialDup.allianceId;

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${token}`)
        .send({ scriptVersion: "0.1.0", reports: [partialDup] })
        .expect(204);

      // Duplicate report was skipped, cityState & players refreshed cityName while preserving omitted fields
      const reports2 = await getDb().collection("reports").find({ cityId: 201 }).toArray();
      expect(reports2).toHaveLength(1);

      const state2 = await getDb().collection("cityState").findOne({ worldId: "us145", cityId: 201 });
      expect(state2.cityName).toBe("Renamed City");
      expect(state2.lastReportId.equals(firstReportId)).toBe(true);
      expect(state2.x).toBe(412);
      expect(state2.y).toBe(533);
      expect(state2.allianceId).toBe(88);

      const player2 = await getDb().collection("players").findOne({ worldId: "us145", playerId: 500 });
      expect(player2.lastCityName).toBe("Renamed City");
      expect(player2.currentAllianceId).toBe(88);

      // Third submit within 60s with 1-unit change -> inserts new report and advances lastReportId
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${token}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [makeReport({ cityId: 201, troops: { sword: 121, archer: 80 } })],
        })
        .expect(204);

      const reports3 = await getDb()
        .collection("reports")
        .find({ cityId: 201 })
        .sort({ insertedAt: 1 })
        .toArray();
      expect(reports3).toHaveLength(2);
      const state3 = await getDb().collection("cityState").findOne({ worldId: "us145", cityId: 201 });
      expect(state3.lastReportId.equals(reports3[1]._id)).toBe(true);
    });

    it("handles 50-city batches with batched dedup and enforces owner-only reads", async () => {
      const { token: tokenA } = await createConsentedUser("owner_a");
      const { token: tokenB } = await createConsentedUser("owner_b");

      const batch = Array.from({ length: 50 }, (_, idx) =>
        makeReport({ cityId: 1000 + idx, cityName: `City ${idx}`, troops: { sword: 10 + idx } }),
      );

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ scriptVersion: "0.1.0", reports: batch })
        .expect(204);
      expect(await getDb().collection("reports").countDocuments({})).toBe(50);

      // Re-submitting identical 50-city batch inserts 0 new reports
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ scriptVersion: "0.1.0", reports: batch })
        .expect(204);
      expect(await getDb().collection("reports").countDocuments({})).toBe(50);

      // Owner A can query their own city; Owner B sees null (strict per-user scoping)
      const ownLast = await request(app)
        .get("/api/reports/last?cityId=1000&worldId=us145")
        .set("Authorization", `Bearer ${tokenA}`)
        .expect(200);
      expect(ownLast.body.lastReportedAt).toBeTruthy();

      const otherLast = await request(app)
        .get("/api/reports/last?cityId=1000&worldId=us145")
        .set("Authorization", `Bearer ${tokenB}`)
        .expect(200);
      expect(otherLast.body.lastReportedAt).toBeNull();

      const ownState = await request(app)
        .get("/api/reports/cityState?cityId=1000&worldId=us145")
        .set("Authorization", `Bearer ${tokenA}`)
        .expect(200);
      expect(ownState.body.troops).toEqual({ sword: 10 });

      const otherState = await request(app)
        .get("/api/reports/cityState?cityId=1000&worldId=us145")
        .set("Authorization", `Bearer ${tokenB}`)
        .expect(200);
      expect(otherState.body.troops).toBeNull();
    });
  });

  describe("3. GDPR Art. 21 Suppression (Fail-Closed) & Privacy Ops", () => {
    it("strips suppressed player from supportDetails and subtracts their counts from supportTroops", async () => {
      const { token } = await createConsentedUser("defender");
      await getDb().collection("suppressedPlayers").insertOne({
        worldId: "us145",
        playerId: 999,
        suppressedAt: new Date(),
      });

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${token}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({
              cityId: 301,
              supportTroops: { bireme: 55, pegasus: 12 },
              supportDetails: [
                { originPlayerId: 999, originPlayerName: "OptedOut", troops: { bireme: 30, pegasus: 12 } },
                { originPlayerId: 888, originPlayerName: "AllowedAlly", troops: { bireme: 25 } },
              ],
            }),
          ],
        })
        .expect(204);

      const savedReport = await getDb().collection("reports").findOne({ cityId: 301 });
      const savedState = await getDb().collection("cityState").findOne({ cityId: 301 });

      for (const doc of [savedReport, savedState]) {
        expect(doc.supportDetails).toHaveLength(1);
        expect(doc.supportDetails[0].originPlayerId).toBe(888);
        expect(doc.supportTroops).toEqual({ bireme: 25 });
      }
    });

    it("fails closed (HTTP 500, 0 documents written) when suppressedPlayers lookup errors", async () => {
      const { token } = await createConsentedUser("fail_closed_user");
      vi.spyOn(console, "error").mockImplementation(() => {});

      const db = getDb();
      const origCollection = db.collection.bind(db);
      vi.spyOn(db, "collection").mockImplementation((name, ...rest) => {
        if (name === "suppressedPlayers") {
          return /** @type {any} */ ({
            find: () => ({
              toArray: () => Promise.reject(new Error("simulated atlas outage")),
            }),
          });
        }
        return origCollection(name, ...rest);
      });

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${token}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({
              cityId: 302,
              supportTroops: { bireme: 20 },
              supportDetails: [{ originPlayerId: 777, troops: { bireme: 20 } }],
            }),
          ],
        })
        .expect(500);

      vi.restoreAllMocks();
      expect(await getDb().collection("reports").countDocuments({ cityId: 302 })).toBe(0);
      expect(await getDb().collection("cityState").countDocuments({ cityId: 302 })).toBe(0);
    });

    it("supports DSAR export/delete, non-user suppression, world-close purge & inactive-account purge", async () => {
      const db = getDb();
      const { token } = await createConsentedUser("carol");

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${token}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({
              worldId: "us145",
              cityId: 401,
              playerId: 501,
              playerName: "CarolIG",
              supportTroops: { bireme: 40 },
              supportDetails: [
                { originPlayerId: 601, originPlayerName: "SupporterA", troops: { bireme: 25 } },
                { originPlayerId: 602, originPlayerName: "SupporterB", troops: { bireme: 15 } },
              ],
            }),
            makeReport({
              worldId: "us146",
              cityId: 402,
              playerId: 501,
              playerName: "CarolIG",
            }),
          ],
        })
        .expect(204);

      // 1. User DSAR export omits passwordHash
      const userExport = await exportUserData(db, "carol");
      expect(userExport.account.username).toBe("carol");
      expect("passwordHash" in userExport.account).toBe(false);
      expect(userExport.reports).toHaveLength(2);

      // 2. Non-user player DSAR export scrubs city owner's troops and other supporters (Art. 15(4))
      const supporterExport = await exportPlayerData(db, "us145", { playerId: 601 });
      expect(supporterExport.supportAppearancesInReports).toHaveLength(1);
      const appearance = supporterExport.supportAppearancesInReports[0];
      expect(appearance.yourSupportGarrisons).toHaveLength(1);
      expect(appearance.yourSupportGarrisons[0].originPlayerId).toBe(601);
      expect("troops" in appearance).toBe(false);
      expect("submittedBy" in appearance).toBe(false);

      // 3. Suppress non-user player 601 on us145
      const supRes = await suppressPlayer(db, "us145", 601, { dryRun: false });
      expect(supRes.reportsToUpdate).toBe(1);
      expect(supRes.cityStatesToUpdate).toBe(1);
      const updatedReport = await db.collection("reports").findOne({ worldId: "us145", cityId: 401 });
      expect(updatedReport.supportDetails.map((d) => d.originPlayerId)).toEqual([602]);
      expect(updatedReport.supportTroops).toEqual({ bireme: 15 });

      const unsup = await unsuppressPlayer(db, "us145", 601);
      expect(unsup.removed).toBe(true);

      // 4. World-close purge wipes us145 without touching us146
      const purgeRes = await purgeWorld(db, "us145", { dryRun: false });
      expect(purgeRes.counts.reports).toBe(1);
      expect(await db.collection("reports").countDocuments({ worldId: "us145" })).toBe(0);
      expect(await db.collection("reports").countDocuments({ worldId: "us146" })).toBe(1);

      // 5. Inactive account purge deletes old accounts while keeping active ones
      await registerUser("ancient_user", "secret123");
      const twoYearsAgo = new Date(Date.now() - 730 * 24 * 60 * 60 * 1000);
      await db.collection("users").updateOne(
        { username: "ancient_user" },
        { $set: { createdAt: twoYearsAgo, lastLoggedInAt: null, lastReportedAt: null } },
      );

      const inactiveRes = await purgeInactiveUsers(db, { inactiveDays: 365, dryRun: false });
      expect(inactiveRes.matchedUsers).toBe(1);
      expect(inactiveRes.details[0].username).toBe("ancient_user");
      expect(await db.collection("users").findOne({ username: "ancient_user" })).toBeNull();
      expect(await db.collection("users").findOne({ username: "carol" })).not.toBeNull();

      // 6. User DSAR deletion removes remaining carol data
      const delRes = await deleteUserData(db, "carol", { dryRun: false });
      expect(delRes.found).toBe(true);
      expect(await db.collection("users").findOne({ username: "carol" })).toBeNull();
      expect(await db.collection("reports").countDocuments({})).toBe(0);
    });
  });

  describe("4. Security, CORS Boundary, Rate Limiting & Payload Size Cap", () => {
    it("allows https://*.grepolis.com CORS and rejects lookalike/HTTP origins", async () => {
      const okRes = await request(app)
        .get("/api/policy/status")
        .set("Origin", "https://us145.grepolis.com")
        .expect(200);
      expect(okRes.headers["access-control-allow-origin"]).toBe("https://us145.grepolis.com");

      for (const badOrigin of [
        "https://evil-grepolis.com",
        "https://grepolis.com.evil.com",
        "http://us145.grepolis.com",
      ]) {
        const res = await request(app)
          .get("/api/policy/status")
          .set("Origin", badOrigin)
          .expect(200);
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      }
    });

    it("honors X-Forwarded-For (trust proxy = 1) for login rate limiting and returns 429 above threshold", async () => {
      const rateLimitedApp = createApp({
        loginRateLimit: { max: 3, windowMs: 60_000 },
      });

      for (let i = 0; i < 3; i++) {
        await request(rateLimitedApp)
          .post("/api/auth/login")
          .set("X-Forwarded-For", "203.0.113.10")
          .send({ username: "nobody", password: "wrong" })
          .expect(401);
      }

      // 4th attempt from same forwarded IP hits 429
      await request(rateLimitedApp)
        .post("/api/auth/login")
        .set("X-Forwarded-For", "203.0.113.10")
        .send({ username: "nobody", password: "wrong" })
        .expect(429);

      // Different forwarded IP is unaffected (proves trust proxy = 1 works)
      await request(rateLimitedApp)
        .post("/api/auth/login")
        .set("X-Forwarded-For", "203.0.113.11")
        .send({ username: "nobody", password: "wrong" })
        .expect(401);
    });

    it("rejects oversized JSON payloads (> 1mb) with HTTP 413", async () => {
      const { token } = await createConsentedUser("big_payload_user");
      const hugePadding = "x".repeat(1.2 * 1024 * 1024);

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${token}`)
        .send({ scriptVersion: "0.1.0", padding: hugePadding, reports: [makeReport()] })
        .expect(413);
    });
  });

  describe("5. Static Hosting & Login Session Relay", () => {
    it("serves /, /install, /login, /login/success, /privacy, and /api/policy/status with 200", async () => {
      await request(app).get("/").expect(200);
      await request(app).get("/install").expect(200);
      await request(app).get("/login").expect(200);
      await request(app).get("/login/success").expect(200);
      await request(app).get("/privacy").expect(200);

      const status = await request(app).get("/api/policy/status").expect(200);
      expect(status.body.currentVersion).toBe(CURRENT_POLICY_VERSION);
    });

    it("relays single-use login session token via POST/GET /api/auth/session/:sessionId", async () => {
      await request(app).get("/api/auth/session/rel-1").expect(404);
      await request(app).post("/api/auth/session/rel-1").send({ token: "jwt-123" }).expect(204);
      const claimed = await request(app).get("/api/auth/session/rel-1").expect(200);
      expect(claimed.body.token).toBe("jwt-123");
      await request(app).get("/api/auth/session/rel-1").expect(404);
    });
  });
});
