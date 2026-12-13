import { INACTIVE_ACCOUNT_DAYS } from "../shared/policy.js";
import { SuppressedPlayerDocument } from "./database/suppressedPlayerDocument.js";

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function subtractRemovedSupport(doc, removed) {
  const remaining = (doc.supportDetails || []).filter((d) => !removed.includes(d));
  const update = { supportDetails: remaining };

  if (doc.supportTroops) {
    const adjusted = { ...doc.supportTroops };
    for (const detail of removed) {
      for (const [unit, count] of Object.entries(detail.troops || {})) {
        const nextCount = (adjusted[unit] || 0) - count;
        if (nextCount > 0) adjusted[unit] = nextCount;
        else delete adjusted[unit];
      }
    }
    update.supportTroops = adjusted;
  }

  return update;
}

// GDPR Art. 15 (access) + Art. 20 (data portability): returns a structured
// JSON bundle of everything stored for a GT Magic Eye account, omitting
// credential secrets (passwordHash and refresh-token hashes).
export async function exportUserData(db, username) {
  const user = await db
    .collection("users")
    .findOne({ username }, { projection: { passwordHash: 0 } });
  if (!user) return null;

  const userIdStr = String(user._id);
  const [players, cityStates, reports, activeSessions, teamMemberships] = await Promise.all([
    db.collection("players").find({ submittedById: userIdStr }).toArray(),
    db.collection("cityState").find({ "lastReportedBy._id": userIdStr }).toArray(),
    db
      .collection("reports")
      .find({ "submittedBy._id": userIdStr })
      .sort({ insertedAt: -1 })
      .toArray(),
    db
      .collection("refreshTokens")
      .find({ userId: user._id }, { projection: { tokenHash: 0, previousTokenHash: 0 } })
      .sort({ lastUsedAt: -1 })
      .toArray(),
    db
      .collection("teamMemberships")
      .find({ userId: user._id }, { projection: { invitedByCodeId: 0 } })
      .toArray(),
  ]);

  return {
    exportedAt: new Date().toISOString(),
    subject: { type: "user", username },
    account: user,
    activeSessions,
    teamMemberships,
    players,
    cityStates,
    reports,
  };
}

// GDPR Art. 17 (erasure): deletes a GT Magic Eye account together with every
// refresh session, team membership, user-created invite, report, cityState,
// and player projection for that account.
export async function deleteUserData(db, username, { dryRun = true } = {}) {
  const user = await db
    .collection("users")
    .findOne({ username }, { projection: { _id: 1, username: 1 } });
  if (!user) {
    return {
      dryRun,
      found: false,
      username,
      counts: {
        users: 0,
        refreshTokens: 0,
        teamMemberships: 0,
        teamInvites: 0,
        players: 0,
        cityState: 0,
        reports: 0,
      },
    };
  }

  const userIdStr = String(user._id);
  const [
    refreshTokensCount,
    teamMembershipsCount,
    teamInvitesCount,
    playersCount,
    cityStateCount,
    reportsCount,
  ] = await Promise.all([
    db.collection("refreshTokens").countDocuments({ userId: user._id }),
    db.collection("teamMemberships").countDocuments({ userId: user._id }),
    db.collection("teamInvites").countDocuments({ createdByUserId: user._id }),
    db.collection("players").countDocuments({ submittedById: userIdStr }),
    db.collection("cityState").countDocuments({ "lastReportedBy._id": userIdStr }),
    db.collection("reports").countDocuments({ "submittedBy._id": userIdStr }),
  ]);

  if (!dryRun) {
    await Promise.all([
      db.collection("refreshTokens").deleteMany({ userId: user._id }),
      db.collection("teamMemberships").deleteMany({ userId: user._id }),
      db.collection("teamInvites").deleteMany({ createdByUserId: user._id }),
      db.collection("reports").deleteMany({ "submittedBy._id": userIdStr }),
      db.collection("cityState").deleteMany({ "lastReportedBy._id": userIdStr }),
      db.collection("players").deleteMany({ submittedById: userIdStr }),
      db.collection("users").deleteOne({ _id: user._id }),
    ]);
  }

  return {
    dryRun,
    found: true,
    username,
    counts: {
      users: 1,
      refreshTokens: refreshTokensCount,
      teamMemberships: teamMembershipsCount,
      teamInvites: teamInvitesCount,
      players: playersCount,
      cityState: cityStateCount,
      reports: reportsCount,
    },
  };
}

// GDPR Art. 15 access for any Grepolis player (including non-users without a
// GT Magic Eye account). Under Art. 15(4), entries where the requester appears
// only as a supporter in another player's city report are projected down to
// ONLY the requester's own supportDetails records — never exposing the city
// owner's native troops, account identity, or other supporters' garrisons.
/**
 * @param {import("mongodb").Db} db
 * @param {string} worldId
 * @param {{ playerId?: number, playerName?: string }} [options]
 */
export async function exportPlayerData(db, worldId, { playerId, playerName } = {}) {
  const hasId = Number.isInteger(playerId);
  const nameRegex =
    typeof playerName === "string" && playerName.trim()
      ? new RegExp(`^${escapeRegExp(playerName.trim())}$`, "i")
      : null;

  if (!hasId && !nameRegex) {
    throw new Error("Either an integer playerId or a playerName is required");
  }

  const ownerOr = [];
  const supportOr = [];
  if (hasId) {
    ownerOr.push({ playerId });
    supportOr.push({ "supportDetails.originPlayerId": playerId });
  }
  if (nameRegex) {
    ownerOr.push({ playerName: nameRegex });
    supportOr.push({ "supportDetails.originPlayerName": nameRegex });
  }

  const matchesSupportDetail = (detail) =>
    (hasId && detail.originPlayerId === playerId) ||
    (nameRegex && typeof detail.originPlayerName === "string" && nameRegex.test(detail.originPlayerName));

  const [playerDocs, suppressedDocs, ownedCityStates, supportCityStates, ownedReports, supportReports] =
    await Promise.all([
      db.collection("players").find({ worldId, $or: ownerOr }).toArray(),
      hasId
        ? db.collection("suppressedPlayers").find({ worldId, playerId }).toArray()
        : Promise.resolve([]),
      db.collection("cityState").find({ worldId, $or: ownerOr }).toArray(),
      db.collection("cityState").find({ worldId, $or: supportOr }).toArray(),
      db.collection("reports").find({ worldId, $or: ownerOr }).sort({ insertedAt: -1 }).toArray(),
      db.collection("reports").find({ worldId, $or: supportOr }).sort({ insertedAt: -1 }).toArray(),
    ]);

  const scrubSupportOnlyDoc = (doc, timestampField) => ({
    worldId: doc.worldId,
    targetCityId: doc.cityId,
    [timestampField]: doc[timestampField],
    yourSupportGarrisons: (doc.supportDetails || []).filter(matchesSupportDetail),
  });

  return {
    exportedAt: new Date().toISOString(),
    subject: {
      type: "grepolis_player",
      worldId,
      ...(hasId ? { playerId } : {}),
      ...(playerName ? { playerName } : {}),
    },
    suppressedFromFutureCollection: suppressedDocs.length > 0,
    playerRecords: playerDocs,
    ownedCityStates,
    ownedReports,
    supportAppearancesInCityStates: supportCityStates.map((doc) =>
      scrubSupportOnlyDoc(doc, "lastReportedAt")
    ),
    supportAppearancesInReports: supportReports.map((doc) =>
      scrubSupportOnlyDoc(doc, "insertedAt")
    ),
  };
}

// GDPR Art. 17 + Art. 21 (deletion + objection for non-user players): strips
// every supportDetails entry matching originPlayerId from existing reports and
// cityState projections (adjusting supportTroops), deletes any non-user player
// projection, and adds { worldId, playerId } to `suppressedPlayers` so future
// POST /api/reports calls automatically discard this player's support data.
export async function suppressPlayer(db, worldId, playerId, { dryRun = true } = {}) {
  if (!worldId || typeof worldId !== "string") {
    throw new Error("worldId is required");
  }
  if (!Number.isInteger(playerId)) {
    throw new Error("playerId must be an integer");
  }

  const filter = { worldId, "supportDetails.originPlayerId": playerId };
  const [matchingReports, matchingCityStates, nonUserPlayersCount] = await Promise.all([
    db.collection("reports").find(filter).toArray(),
    db.collection("cityState").find(filter).toArray(),
    db
      .collection("players")
      .countDocuments({ worldId, playerId, submittedById: { $exists: false } }),
  ]);

  if (!dryRun) {
    if (matchingReports.length > 0) {
      const reportOps = matchingReports.map((doc) => {
        const removed = (doc.supportDetails || []).filter((d) => d.originPlayerId === playerId);
        return {
          updateOne: {
            filter: { _id: doc._id },
            update: { $set: subtractRemovedSupport(doc, removed) },
          },
        };
      });
      await db.collection("reports").bulkWrite(reportOps);
    }

    if (matchingCityStates.length > 0) {
      const cityOps = matchingCityStates.map((doc) => {
        const removed = (doc.supportDetails || []).filter((d) => d.originPlayerId === playerId);
        return {
          updateOne: {
            filter: { _id: doc._id },
            update: { $set: subtractRemovedSupport(doc, removed) },
          },
        };
      });
      await db.collection("cityState").bulkWrite(cityOps);
    }

    if (nonUserPlayersCount > 0) {
      await db
        .collection("players")
        .deleteMany({ worldId, playerId, submittedById: { $exists: false } });
    }

    const record = SuppressedPlayerDocument.parse({
      worldId,
      playerId,
      suppressedAt: new Date(),
    });
    await db
      .collection("suppressedPlayers")
      .updateOne({ worldId, playerId }, { $set: record }, { upsert: true });
  }

  return {
    dryRun,
    worldId,
    playerId,
    reportsToUpdate: matchingReports.length,
    cityStatesToUpdate: matchingCityStates.length,
    nonUserPlayerDocsToDelete: nonUserPlayersCount,
    suppressed: !dryRun,
  };
}

export async function unsuppressPlayer(db, worldId, playerId) {
  if (!worldId || !Number.isInteger(playerId)) {
    throw new Error("worldId and integer playerId are required");
  }
  const result = await db.collection("suppressedPlayers").deleteOne({ worldId, playerId });
  return { worldId, playerId, removed: result.deletedCount > 0 };
}

// Deletes all world-scoped data (reports, cityState, players, suppressedPlayers,
// teams, teamMemberships, teamInvites) within 30 days after a Grepolis world closes.
export async function purgeWorld(db, worldId, { dryRun = true } = {}) {
  if (!worldId || typeof worldId !== "string") {
    throw new Error("worldId is required");
  }

  const filter = { worldId };
  const [reports, cityState, players, suppressedPlayers, teams, teamMemberships, teamInvites] =
    await Promise.all([
      db.collection("reports").countDocuments(filter),
      db.collection("cityState").countDocuments(filter),
      db.collection("players").countDocuments(filter),
      db.collection("suppressedPlayers").countDocuments(filter),
      db.collection("teams").countDocuments(filter),
      db.collection("teamMemberships").countDocuments(filter),
      db.collection("teamInvites").countDocuments(filter),
    ]);

  if (!dryRun) {
    await Promise.all([
      db.collection("reports").deleteMany(filter),
      db.collection("cityState").deleteMany(filter),
      db.collection("players").deleteMany(filter),
      db.collection("suppressedPlayers").deleteMany(filter),
      db.collection("teams").deleteMany(filter),
      db.collection("teamMemberships").deleteMany(filter),
      db.collection("teamInvites").deleteMany(filter),
    ]);
  }

  return {
    dryRun,
    worldId,
    counts: {
      reports,
      cityState,
      players,
      suppressedPlayers,
      teams,
      teamMemberships,
      teamInvites,
    },
  };
}

// Deletes accounts whose latest activity (max of lastLoggedInAt, lastReportedAt,
// createdAt) is older than `inactiveDays` (default 365 days), together with
// their submitted reports/projections.
export async function purgeInactiveUsers(
  db,
  { inactiveDays = INACTIVE_ACCOUNT_DAYS, dryRun = true } = {}
) {
  const cutoff = new Date(Date.now() - inactiveDays * 24 * 60 * 60 * 1000);
  const allUsers = await db
    .collection("users")
    .find({}, { projection: { username: 1, createdAt: 1, lastLoggedInAt: 1, lastReportedAt: 1 } })
    .toArray();

  const inactive = allUsers.filter((user) => {
    const timestamps = [user.createdAt, user.lastLoggedInAt, user.lastReportedAt]
      .filter(Boolean)
      .map((d) => new Date(d).getTime());
    const lastActive = timestamps.length > 0 ? Math.max(...timestamps) : 0;
    return lastActive < cutoff.getTime();
  });

  const results = [];
  for (const user of inactive) {
    results.push(await deleteUserData(db, user.username, { dryRun }));
  }

  return {
    dryRun,
    inactiveDays,
    cutoff: cutoff.toISOString(),
    matchedUsers: results.length,
    details: results,
  };
}

// Full emergency / shutdown / InnoGames-request wipe of all collected data.
export async function wipeAllData(db, { dryRun = true } = {}) {
  const collections = [
    "reports",
    "cityState",
    "players",
    "suppressedPlayers",
    "teams",
    "teamMemberships",
    "teamInvites",
    "refreshTokens",
    "users",
  ];
  const counts = {};
  for (const name of collections) {
    counts[name] = await db.collection(name).countDocuments({});
  }

  if (!dryRun) {
    await Promise.all(collections.map((name) => db.collection(name).deleteMany({})));
  }

  return { dryRun, counts };
}
