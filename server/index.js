import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { ReportPayload } from "../shared/payload.js";
import { reportContentSignature } from "../shared/reportDedup.js";
import { CURRENT_POLICY_VERSION, UPCOMING_POLICY_NOTICE } from "../shared/policy.js";
import { connectDb, getDb } from "./db.js";
import { loginUser, refreshUserSession, signUserToken } from "./auth.js";
import { requireAuth, requireAuthIgnoreConsent } from "./middleware/requireAuth.js";
import { storeSessionToken, consumeSessionData } from "./loginSessions.js";
import { ReportDocument } from "./database/reportDocument.js";
import { CityStateDocument } from "./database/cityStateDocument.js";
import { PlayerDocument } from "./database/playerDocument.js";
import {
  createReportsLimiter,
  createLoginLimiter,
  createRefreshLimiter,
  createCityStatesLimiter,
  createTeamJoinLimiter,
} from "./middleware/rateLimit.js";
import { stripUndefined, stripSuppressedSupport } from "./ingestHelpers.js";
import {
  MAX_CITY_STATES_BATCH,
  normalizeWorldId,
  resolveReportTeamsByWorld,
  resolveCityStatesScope,
  listUserTeams,
  createTeamInvite,
  listTeamInvites,
  revokeTeamInvite,
  joinTeamByInviteCode,
  leaveTeam,
} from "./teams.js";

export const GREPOLIS_CORS_ORIGIN = /^https:\/\/([a-z0-9-]+\.)+grepolis\.com$/i;
export const GT_MAP_CORS_ORIGIN = "https://map.grasstouchers.gg";

export const ALLOWED_CORS_ORIGINS = [
  GREPOLIS_CORS_ORIGIN,
  GT_MAP_CORS_ORIGIN,
];

/**
 * Parses comma-separated extra CORS origins from `CORS_EXTRA_ORIGINS` (e.g.
 * `http://localhost:3000` for local GT Map dev), trimming whitespace, stripping
 * trailing slashes, and refusing wildcard `*`.
 *
 * @param {string | undefined} [raw]
 * @returns {string[]}
 */
export function parseExtraCorsOrigins(raw = process.env.CORS_EXTRA_ORIGINS) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter((entry) => Boolean(entry) && entry !== "*");
}

/**
 * Builds the default CORS allowlist for `createApp()`: Grepolis game origins,
 * GT Map production (`https://map.grasstouchers.gg`), plus any explicit dev
 * origins configured in `CORS_EXTRA_ORIGINS`.
 *
 * @param {string | undefined} [extraOriginsRaw]
 * @returns {Array<RegExp | string>}
 */
export function buildDefaultCorsOrigins(extraOriginsRaw = process.env.CORS_EXTRA_ORIGINS) {
  return [...ALLOWED_CORS_ORIGINS, ...parseExtraCorsOrigins(extraOriginsRaw)];
}

async function loadSuppressedPlayers(docs) {
  const idsByWorld = new Map();
  for (const doc of docs) {
    for (const detail of doc.supportDetails || []) {
      if (detail.originPlayerId == null) continue;
      let ids = idsByWorld.get(doc.worldId);
      if (!ids) {
        ids = new Set();
        idsByWorld.set(doc.worldId, ids);
      }
      ids.add(detail.originPlayerId);
    }
  }

  const suppressedByWorld = new Map();
  if (idsByWorld.size === 0) return suppressedByWorld;

  const orClauses = [...idsByWorld.entries()].map(([worldId, ids]) => ({
    worldId,
    playerId: { $in: [...ids] },
  }));
  const rows = await getDb()
    .collection("suppressedPlayers")
    .find({ $or: orClauses }, { projection: { worldId: 1, playerId: 1 } })
    .toArray();

  for (const row of rows) {
    let set = suppressedByWorld.get(row.worldId);
    if (!set) {
      set = new Set();
      suppressedByWorld.set(row.worldId, set);
    }
    set.add(row.playerId);
  }
  return suppressedByWorld;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Same city, same troop/support content, reported again within this
// window — treated as a duplicate and not written again. Grepolis towns
// can only be indexed by their own owner (nobody else sees their Defense
// tab), so this only ever guards against the same user re-submitting
// unchanged data, not a cross-user race.
export const REPORT_DEDUPE_WINDOW_MS = 60 * 1000;

const BatchCityStatesRequestSchema = z.object({
  worldId: z.string(),
  cityIds: z.array(z.number().int().nonnegative().safe()).min(1).max(MAX_CITY_STATES_BATCH),
  includeSupportTroops: z.boolean().optional(),
  mode: z.enum(["full", "coverage_only"]).optional(),
});

/**
 * Builds the Express application without opening a listening socket so
 * integration tests and probes can bind to ephemeral ports cleanly.
 *
 * @param {{
 *   corsOrigin?: RegExp | string | Array<RegExp | string> | boolean,
 *   loginRateLimit?: Record<string, any>,
 *   refreshRateLimit?: Record<string, any>,
 *   reportsRateLimit?: Record<string, any>,
 *   cityStatesRateLimit?: Record<string, any>,
 *   teamJoinRateLimit?: Record<string, any>,
 * }} [options]
 */
export function createApp({
  corsOrigin = buildDefaultCorsOrigins(),
  loginRateLimit = {},
  refreshRateLimit = {},
  reportsRateLimit = {},
  cityStatesRateLimit = {},
  teamJoinRateLimit = {},
} = {}) {
  const app = express();
  const loginLimiter = createLoginLimiter(loginRateLimit);
  const refreshLimiter = createRefreshLimiter(refreshRateLimit);
  const reportsLimiter = createReportsLimiter(reportsRateLimit);
  const cityStatesLimiter = createCityStatesLimiter(cityStatesRateLimit);
  const teamJoinLimiter = createTeamJoinLimiter(teamJoinRateLimit);

  // Cloud Run sits behind Google's front-end proxy — without this, req.ip
  // (and thus IP-keyed rate limiting) sees the proxy's address for every
  // request instead of the real client IP.
  app.set("trust proxy", 1);
  app.use(cors({ origin: corsOrigin }));
  app.use(express.json({ limit: "1mb" }));

  // Serves the bundled payload (grass-touchers.js) and the installable shell
  // (grass-touchers.user.js), both built by the gcp-build step before this
  // container is finalized.
  app.use(express.static(path.join(__dirname, "..", "dist")));

  // Static assets (install page, logo, and the "/" landing page — served as
  // index.html, express.static's default for a directory-index request).
  app.use(express.static(path.join(__dirname, "public")));

  app.get("/install", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "install.html"));
  });

  app.get("/login", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "login.html"));
  });

  app.get("/login/success", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "login-success.html"));
  });

  app.get("/privacy", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "privacy.html"));
  });

  // Public metadata endpoint (no auth, no user/game data) so the userscript can
  // display advance notices before a material privacy policy change takes effect.
  app.get("/api/policy/status", (req, res) => {
    res.status(200).json({
      currentVersion: CURRENT_POLICY_VERSION,
      upcomingNotice: UPCOMING_POLICY_NOTICE,
    });
  });

  app.post("/api/auth/login", loginLimiter, async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: "username and password are required" });
    }

    try {
      const { token, refreshToken } = await loginUser(username, password);
      res.status(200).json({ token, refreshToken });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.post("/api/auth/refresh", refreshLimiter, async (req, res) => {
    const { refreshToken } = req.body || {};
    if (typeof refreshToken !== "string" || !refreshToken) {
      return res.status(400).json({ error: "refreshToken is required" });
    }

    try {
      const rotated = await refreshUserSession(refreshToken);
      res.status(200).json(rotated);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.post("/api/auth/session/:sessionId", (req, res) => {
    const { token, refreshToken } = req.body || {};
    if (!token) {
      return res.status(400).json({ error: "token is required" });
    }
    storeSessionToken(
      req.params.sessionId,
      token,
      typeof refreshToken === "string" ? refreshToken : null
    );
    res.status(204).end();
  });

  app.get("/api/auth/session/:sessionId", (req, res) => {
    const session = consumeSessionData(req.params.sessionId);
    if (!session) {
      return res.status(404).json({ error: "not ready" });
    }
    res.status(200).json(session);
  });

  // Grants consent for CURRENT_POLICY_VERSION. A no-op (returns the existing
  // timestamp/version rather than overwriting it) if the account has already
  // consented to the current policy version; if they consented to an older
  // version, updates both consentedAt and consentedPolicyVersion. Either way,
  // reissues a token so its baked-in consent claims (and the submittedBy /
  // lastReportedBy snapshots embedded in future reports) stay truthful without
  // requiring a re-login. This doesn't invalidate the old token (this server has
  // no denylist for that), and requireAuth always re-checks consent against the
  // DB on every request regardless.
  app.post("/api/consent", requireAuthIgnoreConsent, async (req, res) => {
    if (req.consentedAt && req.consentedPolicyVersion === CURRENT_POLICY_VERSION) {
      return res.status(200).json({
        consentedAt: req.consentedAt,
        consentedPolicyVersion: req.consentedPolicyVersion,
        token: signUserToken({
          ...req.user,
          consentedAt: req.consentedAt,
          consentedPolicyVersion: req.consentedPolicyVersion,
        }),
      });
    }

    const consentedAt = new Date();
    const consentedPolicyVersion = CURRENT_POLICY_VERSION;
    try {
      await getDb()
        .collection("users")
        .updateOne(
          { _id: new ObjectId(req.user._id) },
          { $set: { consentedAt, consentedPolicyVersion } }
        );
    } catch (_err) {
      return res.status(500).json({ error: "failed to record consent" });
    }

    res.status(200).json({
      consentedAt,
      consentedPolicyVersion,
      token: signUserToken({ ...req.user, consentedAt, consentedPolicyVersion }),
    });
  });

  // Withdraws consent, reverting both consentedAt and consentedPolicyVersion to
  // null, and reissues a token for the same staleness reason as POST above.
  // Every authenticated route re-checks consent against the DB on each request
  // (see requireAuth), so the very next request made with any token for this
  // account is rejected with 428 regardless of what it claims.
  app.delete("/api/consent", requireAuthIgnoreConsent, async (req, res) => {
    try {
      await getDb()
        .collection("users")
        .updateOne(
          { _id: new ObjectId(req.user._id) },
          { $set: { consentedAt: null, consentedPolicyVersion: null } }
        );
    } catch (_err) {
      return res.status(500).json({ error: "failed to withdraw consent" });
    }

    res.status(200).json({
      consentedAt: null,
      consentedPolicyVersion: null,
      token: signUserToken({ ...req.user, consentedAt: null, consentedPolicyVersion: null }),
    });
  });

  app.post("/api/reports", requireAuth, reportsLimiter, async (req, res) => {
    const result = ReportPayload.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: result.error.flatten() });
    }

    const payload = result.data;
    const insertedAt = new Date();

    let docs;
    try {
      docs = payload.reports.map((report) => {
        const normalizedWorldId = normalizeWorldId(report.worldId);
        if (!normalizedWorldId) {
          throw new Error("valid alphanumeric worldId is required");
        }
        return ReportDocument.parse({
          scriptVersion: payload.scriptVersion,
          ...report,
          worldId: normalizedWorldId,
          insertedAt,
          submittedBy: req.user,
        });
      });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    // Enforce GDPR Art. 21 objections before persisting: fail closed (500) if
    // the suppression lookup fails rather than risking storing data for a player
    // who opted out.
    try {
      const suppressedByWorld = await loadSuppressedPlayers(docs);
      docs = docs.map((doc) => stripSuppressedSupport(doc, suppressedByWorld));
    } catch (err) {
      console.error("[server] failed to check suppressed players", err);
      return res.status(500).json({ error: "failed to check suppression list" });
    }

    const cutoff = new Date(insertedAt.getTime() - REPORT_DEDUPE_WINDOW_MS);
    let docsToInsert;
    try {
      // Single batched $or lookup instead of an N+1 loop per report; each $or
      // branch matches the compound index { submittedBy._id, cityId, worldId, insertedAt }.
      const uniqueCityPairs = new Map();
      for (const doc of docs) {
        const key = `${doc.worldId}:${doc.cityId}`;
        if (!uniqueCityPairs.has(key)) {
          uniqueCityPairs.set(key, { worldId: doc.worldId, cityId: doc.cityId });
        }
      }

      const dedupeOr = [...uniqueCityPairs.values()].map(({ worldId, cityId }) => ({
        "submittedBy._id": req.user._id,
        cityId,
        worldId,
        insertedAt: { $gte: cutoff },
      }));

      const recentRows = await getDb()
        .collection("reports")
        .find(
          { $or: dedupeOr },
          { projection: { worldId: 1, cityId: 1, troops: 1, supportTroops: 1, supportDetails: 1 } }
        )
        .toArray();

      const signaturesByCity = new Map();
      for (const existing of recentRows) {
        const key = `${existing.worldId}:${existing.cityId}`;
        let sigs = signaturesByCity.get(key);
        if (!sigs) {
          sigs = new Set();
          signaturesByCity.set(key, sigs);
        }
        sigs.add(reportContentSignature(existing));
      }

      docsToInsert = [];
      for (const doc of docs) {
        const key = `${doc.worldId}:${doc.cityId}`;
        let sigs = signaturesByCity.get(key);
        const signature = reportContentSignature(doc);
        if (!sigs || !sigs.has(signature)) {
          docsToInsert.push(doc);
          if (!sigs) {
            sigs = new Set();
            signaturesByCity.set(key, sigs);
          }
          sigs.add(signature);
        }
      }
    } catch (err) {
      console.error("[server] failed to check for duplicate reports", err);
      return res.status(500).json({ error: "failed to check for duplicate reports" });
    }

    if (docsToInsert.length > 0) {
      try {
        // Assigned up front (rather than relying on the driver to mutate
        // docsToInsert with generated ids) so the cityState projection below
        // can point lastReportId at the exact row it was derived from.
        for (const doc of docsToInsert) doc._id = new ObjectId();
        await getDb().collection("reports").insertMany(docsToInsert);
      } catch (err) {
        console.error("[server] failed to persist reports", err);
        return res.status(500).json({ error: "failed to persist reports" });
      }
    }

    // Best-effort — the reports themselves are already persisted, so a hiccup
    // here shouldn't fail the request or block the response. Runs even for an
    // all-duplicates request: the user did still confirm the city, even if
    // nothing new was written.
    try {
      await getDb()
        .collection("users")
        .updateOne({ _id: new ObjectId(req.user._id) }, { $set: { lastReportedAt: insertedAt } });
    } catch (err) {
      console.error("[server] failed to update lastReportedAt", err);
    }

    // Best-effort, same reasoning as above. Runs for every report in the
    // batch, including dedup-suppressed ones — cityName/allianceId aren't part
    // of the dedup signature (see reportContentSignature), so a
    // content-duplicate report can still carry a genuine name/alliance
    // change. A duplicate has no doc._id (nothing new was inserted for it),
    // so its cityState upsert refreshes everything except lastReportId,
    // which keeps pointing at whichever report actually backs it.
    try {
      const reportWorlds = [...new Set(docs.map((doc) => doc.worldId))];
      const activeTeamsByWorld = await resolveReportTeamsByWorld(
        getDb(),
        req.user._id,
        reportWorlds
      );

      const cityStateOps = docs.map((doc) => {
        const activeTeam = activeTeamsByWorld.get(doc.worldId);
        // Stamp teamId only when the submitter belongs to an active team on
        // this world AND the reported city's allianceId matches that team's
        // allianceId. Explicitly write `null` otherwise (preserved by
        // stripUndefined) so leaving a team or switching alliances clears any
        // prior team association.
        const teamId =
          activeTeam &&
          typeof doc.allianceId === "number" &&
          doc.allianceId === activeTeam.allianceId
            ? activeTeam.teamId
            : null;

        const candidate = CityStateDocument.parse({
          worldId: doc.worldId,
          cityId: doc.cityId,
          cityName: doc.cityName,
          playerId: doc.playerId,
          playerName: doc.playerName,
          allianceId: doc.allianceId,
          x: doc.x,
          y: doc.y,
          troops: doc.troops,
          supportTroops: doc.supportTroops,
          supportDetails: doc.supportDetails,
          lastObservedAt: doc.observedAt,
          lastReportedAt: insertedAt,
          lastReportId: doc._id,
          lastReportedBy: doc.submittedBy,
          teamId,
        });

        // Preserve stripUndefined() partial-upsert semantics for optional city
        // metadata (cityName, playerId, allianceId, x, y, lastReportId), while
        // explicitly clearing per-observation support snapshot fields when the
        // incoming report was scraped without them (e.g. Defense tab closed) so
        // stale support counts are never double-counted alongside merged troops.
        /** @type {Record<string, string>} */
        const unsetFields = {};
        if (doc.supportTroops === undefined) unsetFields.supportTroops = "";
        if (doc.supportDetails === undefined) unsetFields.supportDetails = "";

        return {
          updateOne: {
            filter: { worldId: doc.worldId, cityId: doc.cityId },
            update: {
              $set: stripUndefined(candidate),
              ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
            },
            upsert: true,
          },
        };
      });
      if (cityStateOps.length > 0) {
        await getDb().collection("cityState").bulkWrite(cityStateOps);
      }

      // Keyed on the real Grepolis player id (Game.player_id). A batch is
      // currently always one report, but if that ever changes, the
      // most-recently-observed one wins rather than array order.
      const latestDoc = docs.reduce(
        (latest, doc) => (!latest || doc.observedAt > latest.observedAt ? doc : latest),
        null
      );
      // playerId is optional on CityReport — older/un-updated clients won't
      // send it yet, and there's no player identity to upsert without it.
      if (latestDoc && latestDoc.playerId != null) {
        const playerCandidate = PlayerDocument.parse({
          worldId: latestDoc.worldId,
          playerId: latestDoc.playerId,
          playerName: latestDoc.playerName,
          submittedById: latestDoc.submittedBy._id,
          username: latestDoc.submittedBy.username,
          currentAllianceId: latestDoc.allianceId,
          lastCityId: latestDoc.cityId,
          lastCityName: latestDoc.cityName,
          lastReportedAt: insertedAt,
        });
        await getDb()
          .collection("players")
          .updateOne(
            { worldId: latestDoc.worldId, playerId: latestDoc.playerId },
            { $set: stripUndefined(playerCandidate) },
            { upsert: true }
          );
      }
    } catch (err) {
      console.error("[server] failed to update cityState/players projections", err);
    }

    const skipped = docs.length - docsToInsert.length;
    console.log(
      `[server] persisted ${docsToInsert.length}/${docs.length} report(s) from ${req.user.username}` +
        (skipped > 0 ? ` (${skipped} duplicate, skipped)` : "")
    );

    res.status(204).end();
  });

  // worldId is required alongside cityId since Grepolis town ids aren't
  // globally unique across worlds — cityId alone could match the wrong city
  // on a different server. Scoped strictly to req.user._id so a user can only
  // ever query their own submitted reports (never another player's city, even
  // after conquest or a direct API call).
  app.get("/api/reports/last", requireAuth, async (req, res) => {
    const cityId = Number(req.query.cityId);
    const worldId = req.query.worldId;

    if (!Number.isInteger(cityId) || typeof worldId !== "string" || !worldId) {
      return res.status(400).json({ error: "cityId and worldId are required" });
    }

    try {
      const report = await getDb()
        .collection("reports")
        .findOne(
          { cityId, worldId, "submittedBy._id": req.user._id },
          { sort: { insertedAt: -1 }, projection: { insertedAt: 1 } }
        );

      res.status(200).json({ lastReportedAt: report ? report.insertedAt : null });
    } catch (err) {
      console.error("[server] failed to look up last report", err);
      res.status(500).json({ error: "failed to look up last report" });
    }
  });

  // Same worldId + owner-scoping requirement as /api/reports/last. Projects only
  // native troops + freshness — supportTroops/supportDetails/identity fields
  // are deliberately left out since the only consumer (the in-game city report
  // panel) shows native counts only.
  app.get("/api/reports/cityState", requireAuth, async (req, res) => {
    const cityId = Number(req.query.cityId);
    const worldId = req.query.worldId;

    if (!Number.isInteger(cityId) || typeof worldId !== "string" || !worldId) {
      return res.status(400).json({ error: "cityId and worldId are required" });
    }

    try {
      const state = await getDb()
        .collection("cityState")
        .findOne(
          { cityId, worldId, "lastReportedBy._id": req.user._id },
          { projection: { troops: 1, lastReportedAt: 1 } }
        );

      res.status(200).json({
        troops: state ? state.troops : null,
        lastReportedAt: state ? state.lastReportedAt : null,
      });
    } catch (err) {
      console.error("[server] failed to look up city state", err);
      res.status(500).json({ error: "failed to look up city state" });
    }
  });

  // Role-scoped batch city intel read for GT Map Scenario Analysis.
  // - Standard users (`own_only`) receive ONLY their own indexed cities.
  // - Active per-world team leaders (`team_leader`) receive their own cities
  //   plus cities stamped with their team's `teamId` and matching `allianceId`.
  // - Unauthorized / enemy cities are silently omitted (indistinguishable from
  //   unindexed cities). `supportDetails` is never projected or returned.
  app.post("/api/reports/cityStates", requireAuth, cityStatesLimiter, async (req, res) => {
    const parsed = BatchCityStatesRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: `invalid cityStates request (worldId and 1..${MAX_CITY_STATES_BATCH} integer cityIds required)`,
      });
    }

    const worldId = normalizeWorldId(parsed.data.worldId);
    if (!worldId) {
      return res.status(400).json({ error: "valid alphanumeric worldId is required" });
    }

    const uniqueCityIds = [...new Set(parsed.data.cityIds)];
    const includeSupportTroops = parsed.data.includeSupportTroops ?? true;
    const mode = parsed.data.mode ?? "full";

    try {
      const db = getDb();
      const { scope, team } = await resolveCityStatesScope(db, req.user._id, worldId);

      const filter = team
        ? {
            worldId,
            cityId: { $in: uniqueCityIds },
            $or: [
              { "lastReportedBy._id": req.user._id },
              { teamId: team._id, allianceId: team.allianceId },
            ],
          }
        : {
            worldId,
            cityId: { $in: uniqueCityIds },
            "lastReportedBy._id": req.user._id,
          };

      const projection =
        mode === "coverage_only"
          ? { _id: 0, cityId: 1, lastObservedAt: 1, lastReportedAt: 1 }
          : includeSupportTroops
            ? {
                _id: 0,
                cityId: 1,
                lastObservedAt: 1,
                lastReportedAt: 1,
                troops: 1,
                supportTroops: 1,
              }
            : { _id: 0, cityId: 1, lastObservedAt: 1, lastReportedAt: 1, troops: 1 };

      const rows = await db.collection("cityState").find(filter, { projection }).toArray();

      /** @type {Record<string, any>} */
      const cities = {};
      for (const row of rows) {
        /** @type {Record<string, any>} */
        const item = {
          cityId: row.cityId,
          observedAt: new Date(row.lastObservedAt).toISOString(),
          lastReportedAt: new Date(row.lastReportedAt).toISOString(),
        };
        if (mode === "full") {
          item.troops = row.troops || {};
          if (includeSupportTroops) {
            item.supportTroops = row.supportTroops !== undefined ? row.supportTroops : null;
          }
        }
        cities[String(row.cityId)] = item;
      }

      res.status(200).json({
        worldId,
        generatedAt: new Date().toISOString(),
        maxBatchSize: MAX_CITY_STATES_BATCH,
        scope,
        cities,
      });
    } catch (err) {
      console.error("[server] failed to look up batch city states", err);
      res.status(500).json({ error: "failed to look up batch city states" });
    }
  });

  // Lists the authenticated user's active per-world team memberships.
  app.get("/api/teams", requireAuth, async (req, res) => {
    let worldId;
    if (req.query.worldId !== undefined) {
      worldId = normalizeWorldId(req.query.worldId);
      if (!worldId) {
        return res.status(400).json({ error: "valid alphanumeric worldId is required" });
      }
    }

    try {
      const teams = await listUserTeams(
        getDb(),
        req.user._id,
        worldId ? { worldId } : {}
      );
      res.status(200).json({ teams });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error("[server] failed to list user teams", err);
      res.status(500).json({ error: "failed to list teams" });
    }
  });

  // Redeems a leader-issued invite code to explicitly opt in to a same-alliance
  // per-world team.
  app.post("/api/teams/join", requireAuth, teamJoinLimiter, async (req, res) => {
    try {
      const membership = await joinTeamByInviteCode(getDb(), req.user._id, req.body?.code);
      res.status(200).json(membership);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error("[server] failed to join team", err);
      res.status(500).json({ error: "failed to join team" });
    }
  });

  // Creates a hashed invite code for `:teamId` (active team leaders only).
  app.post("/api/teams/:teamId/invites", requireAuth, async (req, res) => {
    if (
      req.body !== undefined &&
      (typeof req.body !== "object" || req.body === null || Array.isArray(req.body))
    ) {
      return res.status(400).json({ error: "request body must be a JSON object" });
    }
    try {
      const invite = await createTeamInvite(
        getDb(),
        req.params.teamId,
        req.user._id,
        req.body || {}
      );
      res.status(201).json(invite);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error("[server] failed to create team invite", err);
      res.status(500).json({ error: "failed to create team invite" });
    }
  });

  // Lists non-secret invite metadata for `:teamId` (active team leaders only).
  app.get("/api/teams/:teamId/invites", requireAuth, async (req, res) => {
    try {
      const invites = await listTeamInvites(getDb(), req.params.teamId, req.user._id);
      res.status(200).json({ invites });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error("[server] failed to list team invites", err);
      res.status(500).json({ error: "failed to list team invites" });
    }
  });

  // Revokes a team invite code (active team leaders only).
  app.delete("/api/teams/:teamId/invites/:inviteId", requireAuth, async (req, res) => {
    try {
      await revokeTeamInvite(
        getDb(),
        req.params.teamId,
        req.params.inviteId,
        req.user._id
      );
      res.status(204).end();
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error("[server] failed to revoke team invite", err);
      res.status(500).json({ error: "failed to revoke team invite" });
    }
  });

  // Leaves `:teamId` immediately (revokes caller's team/leader access and stops
  // sharing future reports; preserves prior in-team snapshots for team leaders).
  app.delete("/api/teams/:teamId/membership", requireAuth, async (req, res) => {
    try {
      await leaveTeam(getDb(), req.params.teamId, req.user._id);
      res.status(204).end();
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error("[server] failed to leave team", err);
      res.status(500).json({ error: "failed to leave team" });
    }
  });

  return app;
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const app = createApp();
  const port = Number(process.env.PORT) || 8080;

  connectDb()
    .then(() => {
      app.listen(port, "0.0.0.0", () => {
        console.log(`Server listening on :${port}`);
      });
    })
    .catch((err) => {
      console.error("Failed to connect to MongoDB", err);
      process.exit(1);
    });
}
