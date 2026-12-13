import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createApp } from "../../server/index.js";
import { getDb } from "../../server/db.js";
import {
  registerUser,
  hashRefreshToken,
  REFRESH_INACTIVITY_MS,
  REFRESH_MAX_LIFETIME_MS,
  REFRESH_ROTATION_GRACE_MS,
  MAX_SESSIONS_PER_USER,
} from "../../server/auth.js";
import {
  exportUserData,
  deleteUserData,
  exportPlayerData,
  suppressPlayer,
  unsuppressPlayer,
  purgeWorld,
  purgeInactiveUsers,
  wipeAllData,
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

    it("relays single-use login session token and refreshToken via POST/GET /api/auth/session/:sessionId", async () => {
      await request(app).get("/api/auth/session/rel-1").expect(404);
      await request(app)
        .post("/api/auth/session/rel-1")
        .send({ token: "jwt-123", refreshToken: "rt-123" })
        .expect(204);
      const claimed = await request(app).get("/api/auth/session/rel-1").expect(200);
      expect(claimed.body).toEqual({ token: "jwt-123", refreshToken: "rt-123" });
      await request(app).get("/api/auth/session/rel-1").expect(404);
    });
  });

  describe("6. Refresh Tokens: Rotation, Sliding/Ceiling TTL, Concurrency Cap, Revocation & PrivacyOps", () => {
    it("issues 1h access JWT + hashed refreshToken on login, rotates atomically, and slides expiresAt clamped at 365d ceiling", async () => {
      const { user, token, refreshToken } = await createConsentedUser("ref_alice");
      expect(typeof refreshToken).toBe("string");
      expect(refreshToken.length).toBeGreaterThanOrEqual(32);

      // Access token expires in 1h (3600s)
      const decoded = /** @type {import("jsonwebtoken").JwtPayload} */ (jwt.decode(token));
      expect(decoded.exp - decoded.iat).toBe(3600);

      // DB stores ONLY SHA-256 hash, never plaintext
      const db = getDb();
      const stored = await db.collection("refreshTokens").findOne({ userId: user._id });
      expect(stored.tokenHash).toBe(hashRefreshToken(refreshToken));
      expect(stored.tokenHash).not.toBe(refreshToken);
      expect(stored.previousTokenHash).toBeUndefined();
      expect(stored.maxExpiresAt.getTime() - stored.createdAt.getTime()).toBe(
        REFRESH_MAX_LIFETIME_MS,
      );

      // Move maxExpiresAt close to now + 10 days to prove sliding window clamps at maxExpiresAt
      const nearCeiling = new Date(Date.now() + 10 * 86400_000);
      await db.collection("refreshTokens").updateOne(
        { _id: stored._id },
        {
          $set: {
            expiresAt: new Date(Date.now() + 5 * 86400_000),
            maxExpiresAt: nearCeiling,
          },
        },
      );

      const rotatedRes = await request(app)
        .post("/api/auth/refresh")
        .send({ refreshToken })
        .expect(200);
      expect(rotatedRes.body.token).toBeTruthy();
      expect(rotatedRes.body.refreshToken).toBeTruthy();
      expect(rotatedRes.body.refreshToken).not.toBe(refreshToken);

      const afterRotate = await db.collection("refreshTokens").findOne({ _id: stored._id });
      expect(afterRotate.tokenHash).toBe(hashRefreshToken(rotatedRes.body.refreshToken));
      expect(afterRotate.previousTokenHash).toBe(hashRefreshToken(refreshToken));
      expect(afterRotate.expiresAt.getTime()).toBe(nearCeiling.getTime());

      // Newly minted access token works immediately on protected endpoints
      await request(app)
        .get("/api/reports/last?cityId=101&worldId=us145")
        .set("Authorization", `Bearer ${rotatedRes.body.token}`)
        .expect(200);
    });

    it("returns 409 within 10s grace window without revoking, and revokes entire family on replay after >10s", async () => {
      const { user, refreshToken: rt1 } = await createConsentedUser("ref_grace");
      const db = getDb();

      const res2 = await request(app)
        .post("/api/auth/refresh")
        .send({ refreshToken: rt1 })
        .expect(200);
      const rt2 = res2.body.refreshToken;

      // Replay rt1 within 10s grace window -> 409, session stays alive
      await request(app).post("/api/auth/refresh").send({ refreshToken: rt1 }).expect(409);
      expect(await db.collection("refreshTokens").countDocuments({ userId: user._id })).toBe(1);

      // Slight Cloud Run NTP clock skew (rotatedAt 25ms ahead of now) -> still 409, NOT revoked
      await db.collection("refreshTokens").updateOne(
        { userId: user._id },
        { $set: { rotatedAt: new Date(Date.now() + 25) } },
      );
      await request(app).post("/api/auth/refresh").send({ refreshToken: rt1 }).expect(409);
      expect(await db.collection("refreshTokens").countDocuments({ userId: user._id })).toBe(1);

      // Backdate rotatedAt past the 10s grace window -> replay rt1 revokes entire family (401)
      await db.collection("refreshTokens").updateOne(
        { userId: user._id },
        { $set: { rotatedAt: new Date(Date.now() - REFRESH_ROTATION_GRACE_MS - 5000) } },
      );

      await request(app).post("/api/auth/refresh").send({ refreshToken: rt1 }).expect(401);
      expect(await db.collection("refreshTokens").countDocuments({ userId: user._id })).toBe(0);

      // Even rt2 is now invalid because the compromised family was deleted
      await request(app).post("/api/auth/refresh").send({ refreshToken: rt2 }).expect(401);
    });

    it("rejects expired or ceiling-exceeded refresh tokens, revokes all sessions on ban (403), and allows refresh for unconsented users while keeping 428 on data routes", async () => {
      const db = getDb();
      const { user, refreshToken } = await createConsentedUser("ref_expiry");

      // Expired sliding window -> 401 and deleted
      await db.collection("refreshTokens").updateOne(
        { userId: user._id },
        { $set: { expiresAt: new Date(Date.now() - 1000) } },
      );
      await request(app).post("/api/auth/refresh").send({ refreshToken }).expect(401);
      expect(await db.collection("refreshTokens").countDocuments({ userId: user._id })).toBe(0);

      // Hard 365d ceiling exceeded even if expiresAt is still in the future -> 401 and deleted
      const ceilingLogin = await request(app)
        .post("/api/auth/login")
        .send({ username: "ref_expiry", password: "Password123!" })
        .expect(200);
      await db.collection("refreshTokens").updateOne(
        { userId: user._id },
        {
          $set: {
            expiresAt: new Date(Date.now() + 30 * 86400_000),
            maxExpiresAt: new Date(Date.now() - 1000),
          },
        },
      );
      await request(app)
        .post("/api/auth/refresh")
        .send({ refreshToken: ceilingLogin.body.refreshToken })
        .expect(401);
      expect(await db.collection("refreshTokens").countDocuments({ userId: user._id })).toBe(0);

      // Deleted user account -> 401 and orphaned refreshToken cleaned up
      const { user: ghostUser, refreshToken: ghostRt } = await createConsentedUser("ref_deleted");
      await db.collection("users").deleteOne({ _id: ghostUser._id });
      await request(app).post("/api/auth/refresh").send({ refreshToken: ghostRt }).expect(401);
      expect(await db.collection("refreshTokens").countDocuments({ userId: ghostUser._id })).toBe(
        0,
      );

      // Banned user -> 403 and ALL active sessions revoked
      const loginA = await request(app)
        .post("/api/auth/login")
        .send({ username: "ref_expiry", password: "Password123!" })
        .expect(200);
      const loginB = await request(app)
        .post("/api/auth/login")
        .send({ username: "ref_expiry", password: "Password123!" })
        .expect(200);
      expect(await db.collection("refreshTokens").countDocuments({ userId: user._id })).toBe(2);

      await db
        .collection("users")
        .updateOne({ _id: user._id }, { $set: { bannedSince: new Date() } });

      await request(app)
        .post("/api/auth/refresh")
        .send({ refreshToken: loginA.body.refreshToken })
        .expect(403);
      expect(await db.collection("refreshTokens").countDocuments({ userId: user._id })).toBe(0);
      await request(app)
        .post("/api/auth/refresh")
        .send({ refreshToken: loginB.body.refreshToken })
        .expect(401);

      // Unconsented user can refresh (to reach POST /api/consent), while data routes remain 428
      await registerUser("ref_unconsented", "Password123!");
      const loginUnconsented = await request(app)
        .post("/api/auth/login")
        .send({ username: "ref_unconsented", password: "Password123!" })
        .expect(200);

      const refreshedUnconsented = await request(app)
        .post("/api/auth/refresh")
        .send({ refreshToken: loginUnconsented.body.refreshToken })
        .expect(200);

      await request(app)
        .get("/api/reports/last?cityId=101&worldId=us145")
        .set("Authorization", `Bearer ${refreshedUnconsented.body.token}`)
        .expect(428);

      await request(app)
        .post("/api/consent")
        .set("Authorization", `Bearer ${refreshedUnconsented.body.token}`)
        .expect(200);
    });

    it("caps concurrent sessions per user at MAX_SESSIONS_PER_USER, rate-limits /api/auth/refresh, and cleans up refreshTokens in privacyOps", async () => {
      const db = getDb();
      const capApp = createApp({
        loginRateLimit: { max: 100, windowMs: 60_000 },
        refreshRateLimit: { max: 3, windowMs: 60_000 },
      });

      await registerUser("ref_cap", "Password123!");
      const tokens = [];
      for (let i = 0; i < MAX_SESSIONS_PER_USER + 3; i++) {
        const res = await request(capApp)
          .post("/api/auth/login")
          .send({ username: "ref_cap", password: "Password123!" })
          .expect(200);
        tokens.push(res.body.refreshToken);
      }

      const user = await db.collection("users").findOne({ username: "ref_cap" });
      expect(await db.collection("refreshTokens").countDocuments({ userId: user._id })).toBe(
        MAX_SESSIONS_PER_USER,
      );

      // Oldest token was evicted (401), newest still valid; rate limit hits 429 on 4th request
      await request(capApp)
        .post("/api/auth/refresh")
        .set("X-Forwarded-For", "198.51.100.5")
        .send({ refreshToken: tokens[0] })
        .expect(401);
      await request(capApp)
        .post("/api/auth/refresh")
        .set("X-Forwarded-For", "198.51.100.5")
        .send({ refreshToken: tokens[tokens.length - 1] })
        .expect(200);
      await request(capApp)
        .post("/api/auth/refresh")
        .set("X-Forwarded-For", "198.51.100.5")
        .send({ refreshToken: "nonexistent" })
        .expect(401);
      await request(capApp)
        .post("/api/auth/refresh")
        .set("X-Forwarded-For", "198.51.100.5")
        .send({ refreshToken: "nonexistent" })
        .expect(429);

      // exportUserData omits tokenHash & previousTokenHash
      const exported = await exportUserData(db, "ref_cap");
      expect(exported.activeSessions).toHaveLength(MAX_SESSIONS_PER_USER);
      for (const s of exported.activeSessions) {
        expect(s.tokenHash).toBeUndefined();
        expect(s.previousTokenHash).toBeUndefined();
        expect(s.expiresAt).toBeInstanceOf(Date);
        expect(s.maxExpiresAt.getTime() - s.createdAt.getTime()).toBe(REFRESH_MAX_LIFETIME_MS);
        expect(s.expiresAt.getTime() - s.lastUsedAt.getTime()).toBeLessThanOrEqual(
          REFRESH_INACTIVITY_MS + 1000,
        );
      }

      // deleteUserData removes refreshTokens
      const del = await deleteUserData(db, "ref_cap", { dryRun: false });
      expect(del.counts.refreshTokens).toBe(MAX_SESSIONS_PER_USER);
      expect(await db.collection("refreshTokens").countDocuments({ userId: user._id })).toBe(0);

      // wipeAllData also wipes refreshTokens
      await createConsentedUser("ref_wipe");
      expect(await db.collection("refreshTokens").countDocuments({})).toBe(1);
      const wipe = await wipeAllData(db, { dryRun: false });
      expect(wipe.counts.refreshTokens).toBe(1);
      expect(await db.collection("refreshTokens").countDocuments({})).toBe(0);
    });
  });
});
