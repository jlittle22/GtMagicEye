import request from "supertest";
import { ObjectId } from "mongodb";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createApp } from "../../server/index.js";
import { getDb } from "../../server/db.js";
import { registerUser, loginUser } from "../../server/auth.js";
import {
  createTeamWithLeader,
  setTeamMemberRole,
  removeTeamMember,
  listTeamsAdmin,
  MAX_CITY_STATES_BATCH,
} from "../../server/teams.js";
import {
  exportUserData,
  deleteUserData,
  purgeWorld,
  wipeAllData,
} from "../../server/privacyOps.js";
import {
  startTestMongo,
  stopTestMongo,
  clearCollections,
  createConsentedUser,
  makeReport,
} from "./setupDb.js";

describe("Role-Scoped Batch City Intel API & Per-World Same-Alliance Teams", () => {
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
    await clearCollections();
  });

  describe("1. POST /api/reports/cityStates — Standard user (own_only) semantics & validation", () => {
    it("returns only caller's cities, distinguishes empty vs unindexed and null vs {} support, and strips supportDetails", async () => {
      const { token: aliceToken } = await createConsentedUser("alice");
      const { token: bobToken } = await createConsentedUser("bob");

      // Alice indexes 3 cities:
      // 101: native troops + Defense tab closed (supportTroops undefined -> null)
      // 102: indexed-empty (0 native troops) + Defense tab open with 0 support ({})
      // 103: native troops + supportTroops + supportDetails (must NEVER leak supportDetails)
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({
              cityId: 101,
              worldId: "us145",
              allianceId: 77,
              troops: { sword: 420, bireme: 180 },
            }),
            makeReport({
              cityId: 102,
              worldId: "us145",
              allianceId: 77,
              troops: {},
              supportTroops: {},
            }),
            makeReport({
              cityId: 103,
              worldId: "us145",
              allianceId: 77,
              troops: { slinger: 250 },
              supportTroops: { bireme: 650 },
              supportDetails: [
                {
                  originPlayerId: 901,
                  originPlayerName: "SecretSupporter",
                  originTownId: 555,
                  troops: { bireme: 650 },
                },
              ],
            }),
          ],
        })
        .expect(204);

      // Bob indexes city 201 on the same world and alliance
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${bobToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({
              cityId: 201,
              worldId: "us145",
              allianceId: 77,
              troops: { light_ship: 300 },
            }),
          ],
        })
        .expect(204);

      // Alice requests her own cities (with duplicate 101), Bob's city (201), and an unindexed city (999)
      const res = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({
          worldId: "US145",
          cityIds: [101, 101, 102, 103, 201, 999],
        })
        .expect(200);

      expect(res.body.worldId).toBe("us145");
      expect(res.body.maxBatchSize).toBe(MAX_CITY_STATES_BATCH);
      expect(res.body.scope).toEqual({ access: "own_only" });
      expect(Object.keys(res.body.cities).sort()).toEqual(["101", "102", "103"]);

      // Unauthorized (201) and unindexed (999) are both identically absent
      expect(res.body.cities["201"]).toBeUndefined();
      expect(res.body.cities["999"]).toBeUndefined();

      // 101: unobserved supportTroops -> null
      expect(res.body.cities["101"].troops).toEqual({ sword: 420, bireme: 180 });
      expect(res.body.cities["101"].supportTroops).toBeNull();
      expect(typeof res.body.cities["101"].observedAt).toBe("string");

      // 102: indexed-empty native troops -> {} and observed-zero support -> {}
      expect(res.body.cities["102"].troops).toEqual({});
      expect(res.body.cities["102"].supportTroops).toEqual({});

      // 103: aggregate supportTroops present, supportDetails/playerName/lastReportedBy completely absent
      expect(res.body.cities["103"].troops).toEqual({ slinger: 250 });
      expect(res.body.cities["103"].supportTroops).toEqual({ bireme: 650 });
      expect(res.body.cities["103"].supportDetails).toBeUndefined();
      expect(res.body.cities["103"].playerName).toBeUndefined();
      expect(res.body.cities["103"].lastReportedBy).toBeUndefined();

      // includeSupportTroops: false omits supportTroops key entirely
      const noSupport = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({
          worldId: "us145",
          cityIds: [101, 103],
          includeSupportTroops: false,
        })
        .expect(200);
      expect("supportTroops" in noSupport.body.cities["101"]).toBe(false);
      expect("supportTroops" in noSupport.body.cities["103"]).toBe(false);
      expect(noSupport.body.cities["103"].troops).toEqual({ slinger: 250 });

      // mode: "coverage_only" omits troops and supportTroops
      const cov = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({
          worldId: "us145",
          cityIds: [101, 103],
          mode: "coverage_only",
        })
        .expect(200);
      expect(Object.keys(cov.body.cities["103"]).sort()).toEqual([
        "cityId",
        "lastReportedAt",
        "observedAt",
      ]);
    });

    it("enforces validation (400), auth/ban/consent (401/403/428), and account-keyed rate limits (429)", async () => {
      await request(app)
        .post("/api/reports/cityStates")
        .send({ worldId: "us145", cityIds: [101] })
        .expect(401);

      await registerUser("unconsented_cs", "Pass1234!");
      const { token: unconsentedToken } = await loginUser("unconsented_cs", "Pass1234!");
      await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${unconsentedToken}`)
        .send({ worldId: "us145", cityIds: [101] })
        .expect(428);

      const { token } = await createConsentedUser("validator_cs");

      // Empty cityIds -> 400
      await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${token}`)
        .send({ worldId: "us145", cityIds: [] })
        .expect(400);

      // Oversized batch (501 > 500) -> 400
      await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${token}`)
        .send({
          worldId: "us145",
          cityIds: Array.from({ length: MAX_CITY_STATES_BATCH + 1 }, (_, i) => i + 1),
        })
        .expect(400);

      // Invalid worldId -> 400
      await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${token}`)
        .send({ worldId: "us-145!", cityIds: [101] })
        .expect(400);

      // Non-integer cityId -> 400
      await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${token}`)
        .send({ worldId: "us145", cityIds: [101.5] })
        .expect(400);

      // Unsafe integer cityId -> 400
      await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${token}`)
        .send({ worldId: "us145", cityIds: [1e25] })
        .expect(400);

      // Rate limit -> 429
      const limitedApp = createApp({ cityStatesRateLimit: { max: 2, windowMs: 60_000 } });
      await request(limitedApp)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${token}`)
        .send({ worldId: "us145", cityIds: [101] })
        .expect(200);
      await request(limitedApp)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${token}`)
        .send({ worldId: "us145", cityIds: [101] })
        .expect(200);
      const res429 = await request(limitedApp)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${token}`)
        .send({ worldId: "us145", cityIds: [101] })
        .expect(429);
      expect(res429.body.error).toMatch(/slow down/i);

      // Banned user -> 403
      await getDb()
        .collection("users")
        .updateOne({ username: "validator_cs" }, { $set: { bannedSince: new Date() } });
      await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${token}`)
        .send({ worldId: "us145", cityIds: [101] })
        .expect(403);
    });
  });

  describe("2. Per-world same-alliance teams, invites, join backfill & team_leader isolation", () => {
    it("allows leader invite lifecycle, backfills same-alliance cities on join, and enforces strict world/alliance/role isolation", async () => {
      const { token: leaderToken } = await createConsentedUser("leader_a");
      const { token: memberToken } = await createConsentedUser("member_a");
      const { token: enemyToken } = await createConsentedUser("enemy_b");

      // Pre-team reports:
      // - leader_a reports 101 (us145, alliance 77) and 109 (us146, alliance 77)
      // - member_a reports 201 (us145, alliance 77), 202 (us145, alliance 88 - other alliance!), 209 (us146, alliance 77)
      // - enemy_b reports 301 (us145, alliance 99) and 302 (us145, alliance 77 - same alliance but NEVER joined team!)
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${leaderToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({ cityId: 101, worldId: "us145", allianceId: 77, troops: { sword: 100 } }),
            makeReport({ cityId: 109, worldId: "us146", allianceId: 77, troops: { sword: 109 } }),
          ],
        })
        .expect(204);

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({
              cityId: 201,
              worldId: "us145",
              allianceId: 77,
              troops: { bireme: 201 },
              supportTroops: { bireme: 50 },
              supportDetails: [{ originPlayerId: 777, troops: { bireme: 50 } }],
            }),
            makeReport({ cityId: 202, worldId: "us145", allianceId: 88, troops: { bireme: 202 } }),
            makeReport({ cityId: 209, worldId: "us146", allianceId: 77, troops: { bireme: 209 } }),
          ],
        })
        .expect(204);

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${enemyToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({ cityId: 301, worldId: "us145", allianceId: 99, troops: { hoplite: 301 } }),
            makeReport({ cityId: 302, worldId: "us145", allianceId: 77, troops: { hoplite: 302 } }),
          ],
        })
        .expect(204);

      // Operator creates Team T for (us145, alliance 77) with leader_a
      const created = await createTeamWithLeader(getDb(), {
        worldId: "us145",
        allianceId: 77,
        name: "Grass Touchers",
        leaderUsername: "leader_a",
      });
      const teamId = created.team.teamId;
      expect(created.backfilledCityStates).toBe(1);

      // Non-member cannot create/list/revoke invites -> 403
      await request(app)
        .post(`/api/teams/${teamId}/invites`)
        .set("Authorization", `Bearer ${memberToken}`)
        .send({ label: "Nope" })
        .expect(403);
      await request(app)
        .get(`/api/teams/${teamId}/invites`)
        .set("Authorization", `Bearer ${memberToken}`)
        .expect(403);

      // Leader creates two invites (one to use, one to revoke)
      const inv1 = await request(app)
        .post(`/api/teams/${teamId}/invites`)
        .set("Authorization", `Bearer ${leaderToken}`)
        .send({ label: "O55 Squad", expiresInHours: 48, maxUses: 5 })
        .expect(201);
      expect(typeof inv1.body.code).toBe("string");
      expect(inv1.body.code.length).toBeGreaterThanOrEqual(16);
      expect(inv1.body.codePrefix).toBe(inv1.body.code.slice(0, 6));

      // Verify raw code is NOT stored in MongoDB
      const rawDbInvite = await getDb()
        .collection("teamInvites")
        .findOne({ _id: new ObjectId(inv1.body.id) });
      expect(rawDbInvite.code).toBeUndefined();
      expect(rawDbInvite.codeHash).toHaveLength(64);
      expect(rawDbInvite.codeHash).not.toBe(inv1.body.code);

      const inv2 = await request(app)
        .post(`/api/teams/${teamId}/invites`)
        .set("Authorization", `Bearer ${leaderToken}`)
        .send({ label: "Temp" })
        .expect(201);

      // List invites -> never leaks code or codeHash
      const listRes = await request(app)
        .get(`/api/teams/${teamId}/invites`)
        .set("Authorization", `Bearer ${leaderToken}`)
        .expect(200);
      expect(listRes.body.invites).toHaveLength(2);
      for (const item of listRes.body.invites) {
        expect(item.code).toBeUndefined();
        expect(item.codeHash).toBeUndefined();
      }

      // Revoke inv2 -> 204, and attempting to join with revoked code fails 404
      await request(app)
        .delete(`/api/teams/${teamId}/invites/${inv2.body.id}`)
        .set("Authorization", `Bearer ${leaderToken}`)
        .expect(204);
      await request(app)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({ code: inv2.body.code })
        .expect(404);

      // member_a joins with inv1 -> 200 and backfills 201 (us145, alliance 77) ONLY
      const joinRes = await request(app)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({ code: inv1.body.code })
        .expect(200);
      expect(joinRes.body).toMatchObject({
        teamId,
        worldId: "us145",
        allianceId: 77,
        teamName: "Grass Touchers",
        role: "member",
      });

      // member_a cannot manage invites even after joining -> 403
      await request(app)
        .post(`/api/teams/${teamId}/invites`)
        .set("Authorization", `Bearer ${memberToken}`)
        .send({})
        .expect(403);

      // member_a reports a brand-new city 203 (us145, alliance 77) -> automatically tagged teamId
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({ cityId: 203, worldId: "us145", allianceId: 77, troops: { archer: 203 } }),
          ],
        })
        .expect(204);

      // Leader queries us145 across all cities -> sees ONLY 101 (own), 201 (backfilled), 203 (new)
      // Does NOT see 202 (other alliance 88), 301 (enemy), or 302 (non-member in same alliance)!
      const leaderUs145 = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${leaderToken}`)
        .send({ worldId: "us145", cityIds: [101, 201, 202, 203, 301, 302] })
        .expect(200);
      expect(leaderUs145.body.scope).toEqual({
        access: "team_leader",
        teamId,
        teamName: "Grass Touchers",
        allianceId: 77,
      });
      expect(Object.keys(leaderUs145.body.cities).sort()).toEqual(["101", "201", "203"]);
      expect(leaderUs145.body.cities["201"].supportDetails).toBeUndefined();
      expect(leaderUs145.body.cities["201"].supportTroops).toEqual({ bireme: 50 });

      // Per-world isolation: leader_a on us146 is NOT a team leader -> own_only (sees 109, NOT 209)
      const leaderUs146 = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${leaderToken}`)
        .send({ worldId: "us146", cityIds: [109, 209] })
        .expect(200);
      expect(leaderUs146.body.scope).toEqual({ access: "own_only" });
      expect(Object.keys(leaderUs146.body.cities)).toEqual(["109"]);

      // Role isolation: member_a on us145 is role "member" -> own_only (sees 201/202/203, NOT leader's 101)
      const memberUs145 = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({ worldId: "us145", cityIds: [101, 201, 202, 203] })
        .expect(200);
      expect(memberUs145.body.scope).toEqual({ access: "own_only" });
      expect(Object.keys(memberUs145.body.cities).sort()).toEqual(["201", "202", "203"]);

      // GET /api/teams with and without ?worldId
      const teamsAll = await request(app)
        .get("/api/teams")
        .set("Authorization", `Bearer ${memberToken}`)
        .expect(200);
      expect(teamsAll.body.teams).toHaveLength(1);
      expect(teamsAll.body.teams[0].teamId).toBe(teamId);

      const teamsOtherWorld = await request(app)
        .get("/api/teams?worldId=us146")
        .set("Authorization", `Bearer ${memberToken}`)
        .expect(200);
      expect(teamsOtherWorld.body.teams).toEqual([]);
    });

    it("enforces idempotent same-team join, cross-team 409 conflict, atomic maxUses race, expiry, and join rate limit", async () => {
      const { token: leader1Token } = await createConsentedUser("l1");
      const { token: leader2Token } = await createConsentedUser("l2");
      const { token: u1Token } = await createConsentedUser("u1");
      const { token: u2Token } = await createConsentedUser("u2");

      const t1 = await createTeamWithLeader(getDb(), {
        worldId: "us145",
        allianceId: 10,
        name: "Team One",
        leaderUsername: "l1",
      });
      const t2 = await createTeamWithLeader(getDb(), {
        worldId: "us145",
        allianceId: 20,
        name: "Team Two",
        leaderUsername: "l2",
      });

      const inv1 = await request(app)
        .post(`/api/teams/${t1.team.teamId}/invites`)
        .set("Authorization", `Bearer ${leader1Token}`)
        .send({ maxUses: 1 })
        .expect(201);
      const inv2 = await request(app)
        .post(`/api/teams/${t2.team.teamId}/invites`)
        .set("Authorization", `Bearer ${leader2Token}`)
        .send({ maxUses: 5 })
        .expect(201);

      // Atomic maxUses: 1 race across two concurrent users -> exactly 1 succeeds (200), 1 gets 404
      const [r1, r2] = await Promise.all([
        request(app)
          .post("/api/teams/join")
          .set("Authorization", `Bearer ${u1Token}`)
          .send({ code: inv1.body.code }),
        request(app)
          .post("/api/teams/join")
          .set("Authorization", `Bearer ${u2Token}`)
          .send({ code: inv1.body.code }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 404]);

      const winnerToken = r1.status === 200 ? u1Token : u2Token;
      const dbInv1 = await getDb()
        .collection("teamInvites")
        .findOne({ _id: new ObjectId(inv1.body.id) });
      expect(dbInv1.useCount).toBe(1);

      // Winner tries joining Team Two on same world -> 409, and inv2.useCount stays 0
      await request(app)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${winnerToken}`)
        .send({ code: inv2.body.code })
        .expect(409);
      const dbInv2 = await getDb()
        .collection("teamInvites")
        .findOne({ _id: new ObjectId(inv2.body.id) });
      expect(dbInv2.useCount).toBe(0);

      // Winner re-joining Team One with a fresh multi-use invite is idempotent 200 without incrementing useCount
      const inv1Multi = await request(app)
        .post(`/api/teams/${t1.team.teamId}/invites`)
        .set("Authorization", `Bearer ${leader1Token}`)
        .send({ maxUses: 5 })
        .expect(201);
      await request(app)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${winnerToken}`)
        .send({ code: inv1Multi.body.code })
        .expect(200);
      const dbInv1Multi = await getDb()
        .collection("teamInvites")
        .findOne({ _id: new ObjectId(inv1Multi.body.id) });
      expect(dbInv1Multi.useCount).toBe(0);

      // Expired invite -> 404
      await getDb()
        .collection("teamInvites")
        .updateOne(
          { _id: new ObjectId(inv2.body.id) },
          { $set: { expiresAt: new Date(Date.now() - 1000) } },
        );
      await request(app)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${r1.status === 404 ? u1Token : u2Token}`)
        .send({ code: inv2.body.code })
        .expect(404);

      // IP rate limit on POST /api/teams/join -> 429
      const limitedApp = createApp({ teamJoinRateLimit: { max: 1, windowMs: 60_000 } });
      await request(limitedApp)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${u1Token}`)
        .send({ code: "bad-code" })
        .expect(404);
      await request(limitedApp)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${u1Token}`)
        .send({ code: "bad-code" })
        .expect(429);
    });
  });

  describe("3. Leaving/removal semantics (Decision #3), sole-leader guard & alliance-switch clearing", () => {
    it("guards sole leader (409), revokes leaver access immediately, retains historical snapshots for leaders, and stamps null on post-departure or alliance-switched reports", async () => {
      const { token: leader1Token } = await createConsentedUser("lead1");
      const { token: leader2Token } = await createConsentedUser("lead2");
      const { token: memberToken } = await createConsentedUser("mem1");

      const created = await createTeamWithLeader(getDb(), {
        worldId: "us145",
        allianceId: 77,
        name: "Grass Touchers",
        leaderUsername: "lead1",
      });
      const teamId = created.team.teamId;

      // Sole leader cannot leave via API -> 409
      await request(app)
        .delete(`/api/teams/${teamId}/membership`)
        .set("Authorization", `Bearer ${leader1Token}`)
        .expect(409);

      // Promote lead2 via CLI helper -> now lead1 CAN leave (204)
      await setTeamMemberRole(getDb(), {
        worldId: "us145",
        allianceId: 77,
        username: "lead2",
        role: "leader",
      });

      const inv = await request(app)
        .post(`/api/teams/${teamId}/invites`)
        .set("Authorization", `Bearer ${leader2Token}`)
        .send({})
        .expect(201);

      await request(app)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({ code: inv.body.code })
        .expect(200);

      // mem1 indexes cities 501 and 502 while on Team T in alliance 77
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({ cityId: 501, worldId: "us145", allianceId: 77, troops: { sword: 501 } }),
            makeReport({ cityId: 502, worldId: "us145", allianceId: 77, troops: { sword: 502 } }),
            makeReport({ cityId: 503, worldId: "us145", allianceId: 77, troops: { sword: 503 } }),
          ],
        })
        .expect(204);

      // While STILL on Team T, mem1 reports city 503 under a different allianceId (99) -> clears teamId to null
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({ cityId: 503, worldId: "us145", allianceId: 99, troops: { sword: 504 } }),
          ],
        })
        .expect(204);

      const afterSwitch = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${leader2Token}`)
        .send({ worldId: "us145", cityIds: [501, 502, 503] })
        .expect(200);
      expect(Object.keys(afterSwitch.body.cities).sort()).toEqual(["501", "502"]);

      // lead1 leaves -> 204, immediately drops to own_only and loses invite permissions (403)
      await request(app)
        .delete(`/api/teams/${teamId}/membership`)
        .set("Authorization", `Bearer ${leader1Token}`)
        .expect(204);
      const lead1AfterLeave = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${leader1Token}`)
        .send({ worldId: "us145", cityIds: [501, 502] })
        .expect(200);
      expect(lead1AfterLeave.body.scope).toEqual({ access: "own_only" });
      expect(lead1AfterLeave.body.cities).toEqual({});
      await request(app)
        .get(`/api/teams/${teamId}/invites`)
        .set("Authorization", `Bearer ${leader1Token}`)
        .expect(403);

      // mem1 leaves -> 204
      await request(app)
        .delete(`/api/teams/${teamId}/membership`)
        .set("Authorization", `Bearer ${memberToken}`)
        .expect(204);

      // Historical snapshots 501 & 502 remain visible to lead2 (Decision #3)
      const afterMemLeave = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${leader2Token}`)
        .send({ worldId: "us145", cityIds: [501, 502] })
        .expect(200);
      expect(Object.keys(afterMemLeave.body.cities).sort()).toEqual(["501", "502"]);

      // After leaving, mem1 re-indexes 502 (with changed troops) and indexes new city 504 -> both stamp teamId: null
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({ cityId: 502, worldId: "us145", allianceId: 77, troops: { sword: 999 } }),
            makeReport({ cityId: 504, worldId: "us145", allianceId: 77, troops: { sword: 504 } }),
          ],
        })
        .expect(204);

      // lead2 still sees historical untouched 501, but NEVER sees post-departure 502 update or new 504
      const afterPostDeparture = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${leader2Token}`)
        .send({ worldId: "us145", cityIds: [501, 502, 504] })
        .expect(200);
      expect(Object.keys(afterPostDeparture.body.cities)).toEqual(["501"]);

      // Admin CLI can list teams and remove even the sole remaining leader (lead2)
      const listed = await listTeamsAdmin(getDb(), { worldId: "us145" });
      expect(listed).toHaveLength(1);
      expect(listed[0].members.map((m) => m.username)).toEqual(["lead2"]);

      const removed = await removeTeamMember(getDb(), {
        worldId: "us145",
        allianceId: 77,
        username: "lead2",
      });
      expect(removed.removed).toBe(true);
    });

    it("normalizes uppercase worldId on POST /api/reports, clears stale supportTroops on Defense-closed re-index, keeps alliance-less cities cleared on idempotent rejoin, and prevents concurrent-leader orphan race", async () => {
      const { token: l1Token } = await createConsentedUser("race_l1");
      const { token: l2Token } = await createConsentedUser("race_l2");
      const { token: memToken } = await createConsentedUser("edge_mem");

      const created = await createTeamWithLeader(getDb(), {
        worldId: "us145",
        allianceId: 77,
        name: "Edge Team",
        leaderUsername: "race_l1",
      });
      const teamId = created.team.teamId;
      await setTeamMemberRole(getDb(), {
        worldId: "us145",
        allianceId: 77,
        username: "race_l2",
        role: "leader",
      });

      // Reject JSON array body on POST /api/teams/:teamId/invites -> 400
      await request(app)
        .post(`/api/teams/${teamId}/invites`)
        .set("Authorization", `Bearer ${l1Token}`)
        .send([])
        .expect(400);

      const inv = await request(app)
        .post(`/api/teams/${teamId}/invites`)
        .set("Authorization", `Bearer ${l1Token}`)
        .send({ maxUses: 10 })
        .expect(201);
      await request(app)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${memToken}`)
        .send({ code: inv.body.code })
        .expect(200);

      // Blocker #1: Register lowercase suppression on us145, then submit uppercase "US145" report
      await getDb()
        .collection("suppressedPlayers")
        .insertOne({ worldId: "us145", playerId: 808, suppressedAt: new Date() });

      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${memToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            makeReport({
              cityId: 701,
              cityName: "Athens",
              worldId: "US145",
              allianceId: 77,
              x: 400,
              y: 500,
              troops: { sword: 100 },
              supportTroops: { bireme: 500 },
              supportDetails: [
                { originPlayerId: 808, originPlayerName: "OptedOut", troops: { bireme: 200 } },
                { originPlayerId: 809, originPlayerName: "Allowed", troops: { bireme: 300 } },
              ],
            }),
          ],
        })
        .expect(204);

      // Stored strictly under lowercase "us145" with suppressed player stripped (500 - 200 = 300)
      const stored701 = await getDb().collection("cityState").findOne({ worldId: "us145", cityId: 701 });
      expect(stored701).toBeTruthy();
      expect(stored701.supportTroops).toEqual({ bireme: 300 });
      expect(await getDb().collection("cityState").countDocuments({ worldId: "US145" })).toBe(0);

      const leaderRead1 = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${l1Token}`)
        .send({ worldId: "us145", cityIds: [701] })
        .expect(200);
      expect(leaderRead1.body.cities["701"].supportTroops).toEqual({ bireme: 300 });

      // Blocker #4: Re-index city 701 with Defense tab closed (supportTroops/supportDetails omitted)
      // Must unset stale supportTroops & supportDetails (returning supportTroops: null, zero double-count)
      // while still preserving optional metadata (cityName, x, y).
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${memToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            {
              cityId: 701,
              worldId: "US145",
              allianceId: 77,
              troops: { sword: 100, bireme: 300 },
              observedAt: new Date().toISOString(),
            },
          ],
        })
        .expect(204);

      const stored701AfterClosed = await getDb()
        .collection("cityState")
        .findOne({ worldId: "us145", cityId: 701 });
      expect(stored701AfterClosed.cityName).toBe("Athens");
      expect(stored701AfterClosed.x).toBe(400);
      expect(stored701AfterClosed.supportTroops).toBeUndefined();
      expect(stored701AfterClosed.supportDetails).toBeUndefined();

      const leaderRead2 = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${l1Token}`)
        .send({ worldId: "us145", cityIds: [701] })
        .expect(200);
      expect(leaderRead2.body.cities["701"].troops).toEqual({ sword: 100, bireme: 300 });
      expect(leaderRead2.body.cities["701"].supportTroops).toBeNull();

      // Blocker #3: Member leaves alliance in-game (allianceId omitted -> undefined) and re-indexes city 701
      // Clears teamId to null; idempotent repeat POST /api/teams/join must NOT re-expose city 701!
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${memToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [
            {
              cityId: 701,
              worldId: "US145",
              troops: { sword: 50 },
              observedAt: new Date().toISOString(),
            },
          ],
        })
        .expect(204);

      const afterAllianceDrop = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${l1Token}`)
        .send({ worldId: "us145", cityIds: [701] })
        .expect(200);
      expect(afterAllianceDrop.body.cities["701"]).toBeUndefined();

      // Idempotent repeat join must NOT backfill city 701 back into team
      await request(app)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${memToken}`)
        .send({ code: inv.body.code })
        .expect(200);

      const afterIdempotentRejoin = await request(app)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${l1Token}`)
        .send({ worldId: "us145", cityIds: [701] })
        .expect(200);
      expect(afterIdempotentRejoin.body.cities["701"]).toBeUndefined();

      // Blocker #2: Concurrent leave by BOTH leaders must NEVER orphan the team (at least 1 leader remains)
      const [leave1, leave2] = await Promise.all([
        request(app)
          .delete(`/api/teams/${teamId}/membership`)
          .set("Authorization", `Bearer ${l1Token}`),
        request(app)
          .delete(`/api/teams/${teamId}/membership`)
          .set("Authorization", `Bearer ${l2Token}`),
      ]);
      const statuses = [leave1.status, leave2.status].sort();
      expect(statuses.includes(409)).toBe(true);
      expect(statuses.every((s) => s === 204 || s === 409)).toBe(true);

      const remainingLeaders = await getDb()
        .collection("teamMemberships")
        .countDocuments({ teamId: new ObjectId(teamId), role: "leader" });
      expect(remainingLeaders).toBeGreaterThanOrEqual(1);
    });
  });

  describe("4. privacyOps lifecycle integration for team collections", () => {
    it("exports teamMemberships, removes memberships + user-created invites on deleteUserData, purges per-world teams, and wipes all", async () => {
      const { token: aliceToken } = await createConsentedUser("priv_alice");
      const { token: bobToken } = await createConsentedUser("priv_bob");

      const tUs145 = await createTeamWithLeader(getDb(), {
        worldId: "us145",
        allianceId: 77,
        name: "Team 145",
        leaderUsername: "priv_alice",
      });
      await setTeamMemberRole(getDb(), {
        worldId: "us145",
        allianceId: 77,
        username: "priv_bob",
        role: "leader",
      });
      await createTeamWithLeader(getDb(), {
        worldId: "us146",
        allianceId: 77,
        name: "Team 146",
        leaderUsername: "priv_bob",
      });
      await setTeamMemberRole(getDb(), {
        worldId: "us146",
        allianceId: 77,
        username: "priv_alice",
        role: "member",
      });

      // Both leaders create invites on us145
      await request(app)
        .post(`/api/teams/${tUs145.team.teamId}/invites`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ label: "Alice Invite" })
        .expect(201);
      await request(app)
        .post(`/api/teams/${tUs145.team.teamId}/invites`)
        .set("Authorization", `Bearer ${bobToken}`)
        .send({ label: "Bob Invite" })
        .expect(201);

      // exportUserData includes teamMemberships without invitedByCodeId
      const exported = await exportUserData(getDb(), "priv_alice");
      expect(exported.teamMemberships).toHaveLength(2);
      for (const m of exported.teamMemberships) {
        expect(m.invitedByCodeId).toBeUndefined();
      }

      // deleteUserData removes priv_alice's teamMemberships AND user-created teamInvites
      const del = await deleteUserData(getDb(), "priv_alice", { dryRun: false });
      expect(del.counts.teamMemberships).toBe(2);
      expect(del.counts.teamInvites).toBe(1);
      expect(
        await getDb().collection("teamMemberships").countDocuments({ worldId: "us145" }),
      ).toBe(1);

      // purgeWorld(us145) removes us145 team, bob's remaining membership & invite, while preserving us146
      const purged = await purgeWorld(getDb(), "us145", { dryRun: false });
      expect(purged.counts.teams).toBe(1);
      expect(purged.counts.teamMemberships).toBe(1);
      expect(purged.counts.teamInvites).toBe(1);
      expect(await getDb().collection("teams").countDocuments({ worldId: "us146" })).toBe(1);

      // wipeAllData clears remaining us146 team + membership
      const wiped = await wipeAllData(getDb(), { dryRun: false });
      expect(wiped.counts.teams).toBe(1);
      expect(wiped.counts.teamMemberships).toBe(1);
      expect(await getDb().collection("teams").countDocuments({})).toBe(0);
      expect(await getDb().collection("teamMemberships").countDocuments({})).toBe(0);
      expect(await getDb().collection("teamInvites").countDocuments({})).toBe(0);
    });
  });
});
