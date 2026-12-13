import crypto from "node:crypto";
import { ObjectId } from "mongodb";
import { TeamDocument } from "./database/teamDocument.js";
import { TeamMembershipDocument, TeamRole } from "./database/teamMembershipDocument.js";
import { TeamInviteDocument } from "./database/teamInviteDocument.js";

export const WORLD_ID_REGEX = /^[a-z0-9]+$/;
export const MAX_CITY_STATES_BATCH = 500;
export const DEFAULT_INVITE_TTL_HOURS = 168; // 7 days
export const MIN_INVITE_TTL_HOURS = 1;
export const MAX_INVITE_TTL_HOURS = 720; // 30 days
export const INVITE_CODE_PREFIX_LEN = 6;

/**
 * @param {string} message
 * @param {number} status
 * @returns {Error & { status: number }}
 */
function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

/**
 * Normalizes a Grepolis world identifier (e.g. `"US145"` -> `"us145"`).
 * Returns `null` if the value is not a valid alphanumeric world ID.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeWorldId(raw) {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (!WORLD_ID_REGEX.test(normalized)) return null;
  return normalized;
}

/**
 * Parses a MongoDB ObjectId string or throws an HTTP 400 error.
 *
 * @param {unknown} raw
 * @param {string} fieldName
 * @returns {ObjectId}
 */
export function parseObjectId(raw, fieldName) {
  if (typeof raw !== "string" || !ObjectId.isValid(raw) || String(new ObjectId(raw)) !== raw) {
    throw httpError(`invalid ${fieldName}`, 400);
  }
  return new ObjectId(raw);
}

/**
 * Generates a paste-friendly 96-bit base64url invite code (~16 chars).
 *
 * @returns {string}
 */
export function generateInviteCode() {
  return crypto.randomBytes(12).toString("base64url");
}

/**
 * Hashes a raw team invite code with SHA-256 (64-char hex).
 *
 * @param {string} rawCode
 * @returns {string}
 */
export function hashInviteCode(rawCode) {
  return crypto.createHash("sha256").update(rawCode).digest("hex");
}

/**
 * @param {any} membership
 * @param {any} team
 */
export function formatTeamMembershipSummary(membership, team) {
  return {
    teamId: String(team._id),
    worldId: team.worldId,
    allianceId: team.allianceId,
    teamName: team.name,
    role: membership.role,
    joinedAt: new Date(membership.joinedAt).toISOString(),
  };
}

/**
 * @param {any} invite
 */
export function formatTeamInviteSummary(invite) {
  return {
    id: String(invite._id),
    teamId: String(invite.teamId),
    worldId: invite.worldId,
    codePrefix: invite.codePrefix,
    label: invite.label ?? null,
    createdAt: new Date(invite.createdAt).toISOString(),
    expiresAt: new Date(invite.expiresAt).toISOString(),
    maxUses: invite.maxUses ?? null,
    useCount: invite.useCount,
    revokedAt: invite.revokedAt ? new Date(invite.revokedAt).toISOString() : null,
  };
}

/**
 * Backfills `cityState.teamId` for cities already indexed by `userIdStr` on
 * `worldId` whose `allianceId` matches the team's `allianceId`.
 * Uses the `{ worldId: 1, "lastReportedBy._id": 1 }` index (`IXSCAN`).
 *
 * @param {import("mongodb").Db} db
 * @param {{ worldId: string, userIdStr: string, teamId: ObjectId, allianceId: number }} params
 * @returns {Promise<number>}
 */
export async function backfillMemberCityStates(db, { worldId, userIdStr, teamId, allianceId }) {
  const result = await db
    .collection("cityState")
    .updateMany({ worldId, "lastReportedBy._id": userIdStr, allianceId }, { $set: { teamId } });
  return result.modifiedCount;
}

/**
 * Batched lookup used during `POST /api/reports` to resolve the submitter's
 * active same-alliance team (if any) for each unique `worldId` in the batch.
 *
 * @param {import("mongodb").Db} db
 * @param {string} userIdStr
 * @param {string[]} worldIds
 * @returns {Promise<Map<string, { teamId: ObjectId, allianceId: number }>>}
 */
export async function resolveReportTeamsByWorld(db, userIdStr, worldIds) {
  const byWorld = new Map();
  if (!worldIds.length || !ObjectId.isValid(userIdStr)) return byWorld;

  const userObjectId = new ObjectId(userIdStr);
  const memberships = await db
    .collection("teamMemberships")
    .find(
      worldIds.length === 1
        ? { worldId: worldIds[0], userId: userObjectId }
        : { worldId: { $in: worldIds }, userId: userObjectId },
      { projection: { worldId: 1, teamId: 1 } }
    )
    .toArray();

  if (memberships.length === 0) return byWorld;

  const teamIds = memberships.map((m) => m.teamId);
  const teams = await db
    .collection("teams")
    .find({ _id: { $in: teamIds } }, { projection: { worldId: 1, allianceId: 1 } })
    .toArray();

  const teamsById = new Map(teams.map((t) => [String(t._id), t]));
  for (const membership of memberships) {
    const team = teamsById.get(String(membership.teamId));
    if (team && team.worldId === membership.worldId) {
      byWorld.set(membership.worldId, {
        teamId: team._id,
        allianceId: team.allianceId,
      });
    }
  }
  return byWorld;
}

/**
 * Resolves the caller's effective access scope for `POST /api/reports/cityStates`
 * on a specific `worldId`. Fails closed to `"own_only"` whenever the caller is
 * not an active `"leader"` of a valid team on that world.
 *
 * @param {import("mongodb").Db} db
 * @param {string} userIdStr
 * @param {string} worldId
 * @returns {Promise<{
 *   scope:
 *     | { access: "own_only" }
 *     | { access: "team_leader", teamId: string, teamName: string, allianceId: number },
 *   team: any | null,
 * }>}
 */
export async function resolveCityStatesScope(db, userIdStr, worldId) {
  if (!ObjectId.isValid(userIdStr)) {
    return { scope: { access: "own_only" }, team: null };
  }

  const membership = await db
    .collection("teamMemberships")
    .findOne(
      { worldId, userId: new ObjectId(userIdStr) },
      { projection: { teamId: 1, role: 1 } }
    );

  if (!membership || membership.role !== "leader") {
    return { scope: { access: "own_only" }, team: null };
  }

  const team = await db
    .collection("teams")
    .findOne({ _id: membership.teamId }, { projection: { worldId: 1, allianceId: 1, name: 1 } });

  if (!team || team.worldId !== worldId) {
    return { scope: { access: "own_only" }, team: null };
  }

  return {
    scope: {
      access: "team_leader",
      teamId: String(team._id),
      teamName: team.name,
      allianceId: team.allianceId,
    },
    team,
  };
}

/**
 * Lists the authenticated user's active team memberships, optionally filtered
 * to a single `worldId`.
 *
 * @param {import("mongodb").Db} db
 * @param {string} userIdStr
 * @param {{ worldId?: string }} [options]
 */
export async function listUserTeams(db, userIdStr, { worldId } = {}) {
  const userObjectId = parseObjectId(userIdStr, "userId");
  const filter = worldId ? { worldId, userId: userObjectId } : { userId: userObjectId };
  const memberships = await db.collection("teamMemberships").find(filter).toArray();
  if (memberships.length === 0) return [];

  const teams = await db
    .collection("teams")
    .find({ _id: { $in: memberships.map((m) => m.teamId) } })
    .toArray();
  const teamsById = new Map(teams.map((t) => [String(t._id), t]));

  return memberships
    .map((m) => {
      const team = teamsById.get(String(m.teamId));
      return team ? formatTeamMembershipSummary(m, team) : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.worldId.localeCompare(b.worldId) || a.teamName.localeCompare(b.teamName));
}

/**
 * Verifies the caller is an active `leader` of `teamIdRaw`, returning `{ team, membership }`.
 * Throws `400` on malformed ObjectId and `403` otherwise (including non-existent teams
 * to avoid leaking team IDs to non-leaders).
 *
 * @param {import("mongodb").Db} db
 * @param {string} teamIdRaw
 * @param {string} userIdStr
 */
export async function requireTeamLeader(db, teamIdRaw, userIdStr) {
  const teamObjectId = parseObjectId(teamIdRaw, "teamId");
  const userObjectId = parseObjectId(userIdStr, "userId");

  const membership = await db
    .collection("teamMemberships")
    .findOne({ teamId: teamObjectId, role: "leader", userId: userObjectId });

  if (!membership) {
    throw httpError("team leader role required", 403);
  }

  const team = await db.collection("teams").findOne({ _id: teamObjectId });
  if (!team) {
    throw httpError("team leader role required", 403);
  }

  return { team, membership };
}

/**
 * Creates a hashed invite code for `teamIdRaw` (leader-only). Returns the raw
 * `code` once alongside the non-secret summary fields.
 *
 * @param {import("mongodb").Db} db
 * @param {string} teamIdRaw
 * @param {string} userIdStr
 * @param {{ label?: unknown, expiresInHours?: unknown, maxUses?: unknown }} [options]
 * @param {Date} [now]
 */
export async function createTeamInvite(
  db,
  teamIdRaw,
  userIdStr,
  { label, expiresInHours, maxUses } = {},
  now = new Date()
) {
  const { team } = await requireTeamLeader(db, teamIdRaw, userIdStr);
  const userObjectId = new ObjectId(userIdStr);

  let normalizedLabel;
  if (label !== undefined && label !== null) {
    if (typeof label !== "string") {
      throw httpError("label must be a string", 400);
    }
    const trimmed = label.trim();
    if (trimmed.length > 120) {
      throw httpError("label must be at most 120 characters", 400);
    }
    if (trimmed.length > 0) normalizedLabel = trimmed;
  }

  let ttlHours = DEFAULT_INVITE_TTL_HOURS;
  if (expiresInHours !== undefined) {
    if (
      typeof expiresInHours !== "number" ||
      !Number.isInteger(expiresInHours) ||
      expiresInHours < MIN_INVITE_TTL_HOURS ||
      expiresInHours > MAX_INVITE_TTL_HOURS
    ) {
      throw httpError(
        `expiresInHours must be an integer between ${MIN_INVITE_TTL_HOURS} and ${MAX_INVITE_TTL_HOURS}`,
        400
      );
    }
    ttlHours = expiresInHours;
  }

  let normalizedMaxUses = null;
  if (maxUses !== undefined && maxUses !== null) {
    if (typeof maxUses !== "number" || !Number.isSafeInteger(maxUses) || maxUses < 1) {
      throw httpError("maxUses must be a positive integer or null", 400);
    }
    normalizedMaxUses = maxUses;
  }

  const rawCode = generateInviteCode();
  const expiresAt = new Date(now.getTime() + ttlHours * 60 * 60 * 1000);
  const candidate = {
    teamId: team._id,
    worldId: team.worldId,
    codeHash: hashInviteCode(rawCode),
    codePrefix: rawCode.slice(0, INVITE_CODE_PREFIX_LEN),
    ...(normalizedLabel !== undefined ? { label: normalizedLabel } : {}),
    createdByUserId: userObjectId,
    createdAt: now,
    expiresAt,
    maxUses: normalizedMaxUses,
    useCount: 0,
  };

  const doc = TeamInviteDocument.parse(candidate);
  const inserted = await db.collection("teamInvites").insertOne(doc);

  return {
    ...formatTeamInviteSummary({ _id: inserted.insertedId, ...doc }),
    code: rawCode,
  };
}

/**
 * Lists all invites for `teamIdRaw` sorted newest-first (leader-only).
 * Never exposes raw codes or `codeHash`.
 *
 * @param {import("mongodb").Db} db
 * @param {string} teamIdRaw
 * @param {string} userIdStr
 */
export async function listTeamInvites(db, teamIdRaw, userIdStr) {
  const { team } = await requireTeamLeader(db, teamIdRaw, userIdStr);
  const rows = await db
    .collection("teamInvites")
    .find({ teamId: team._id }, { projection: { codeHash: 0 } })
    .sort({ createdAt: -1 })
    .toArray();
  return rows.map(formatTeamInviteSummary);
}

/**
 * Revokes an invite belonging to `teamIdRaw` (leader-only). Idempotent if
 * already revoked; returns `404` if the invite does not exist on this team.
 *
 * @param {import("mongodb").Db} db
 * @param {string} teamIdRaw
 * @param {string} inviteIdRaw
 * @param {string} userIdStr
 * @param {Date} [now]
 */
export async function revokeTeamInvite(
  db,
  teamIdRaw,
  inviteIdRaw,
  userIdStr,
  now = new Date()
) {
  const { team } = await requireTeamLeader(db, teamIdRaw, userIdStr);
  const inviteObjectId = parseObjectId(inviteIdRaw, "inviteId");

  const invite = await db
    .collection("teamInvites")
    .findOne({ _id: inviteObjectId, teamId: team._id }, { projection: { _id: 1, revokedAt: 1 } });

  if (!invite) {
    throw httpError("invite not found", 404);
  }

  if (!invite.revokedAt) {
    await db
      .collection("teamInvites")
      .updateOne(
        { _id: invite._id, revokedAt: { $exists: false } },
        { $set: { revokedAt: now } }
      );
  }
}

/**
 * Redeems an invite code so `userIdStr` explicitly opts in to a same-alliance
 * team on that world. Enforces atomic `maxUses`/`expiresAt`/`revokedAt` checks,
 * idempotent same-team joins without burning a use, `409` on cross-team conflict
 * on the same world, and backfills matching same-alliance `cityState.teamId`.
 *
 * @param {import("mongodb").Db} db
 * @param {string} userIdStr
 * @param {unknown} rawCode
 * @param {Date} [now]
 */
export async function joinTeamByInviteCode(db, userIdStr, rawCode, now = new Date()) {
  if (typeof rawCode !== "string" || !rawCode.trim()) {
    throw httpError("invite code is required", 400);
  }

  const userObjectId = parseObjectId(userIdStr, "userId");
  const code = rawCode.trim();
  const codeHash = hashInviteCode(code);

  const invite = await db.collection("teamInvites").findOne({ codeHash });
  if (
    !invite ||
    invite.revokedAt ||
    invite.expiresAt.getTime() <= now.getTime() ||
    (invite.maxUses != null && invite.useCount >= invite.maxUses)
  ) {
    throw httpError("invalid or expired invite code", 404);
  }

  const team = await db.collection("teams").findOne({ _id: invite.teamId });
  if (!team) {
    throw httpError("invalid or expired invite code", 404);
  }

  const existing = await db
    .collection("teamMemberships")
    .findOne({ worldId: team.worldId, userId: userObjectId });

  if (existing) {
    if (existing.teamId.equals(team._id)) {
      // Idempotent read-only no-op: do not burn an invite use and do not
      // re-run cityState backfill (which would undo intentional teamId: null
      // clearing if the player recently left the alliance in-game).
      return formatTeamMembershipSummary(existing, team);
    }
    throw httpError("already a member of another team on this world", 409);
  }

  // Atomically claim one invite use before creating the membership.
  const claim = await db.collection("teamInvites").updateOne(
    {
      _id: invite._id,
      revokedAt: { $exists: false },
      expiresAt: { $gt: now },
      $or: [{ maxUses: null }, { $expr: { $lt: ["$useCount", "$maxUses"] } }],
    },
    { $inc: { useCount: 1 } }
  );

  if (claim.modifiedCount !== 1) {
    throw httpError("invalid or expired invite code", 404);
  }

  const membershipDoc = TeamMembershipDocument.parse({
    teamId: team._id,
    worldId: team.worldId,
    userId: userObjectId,
    role: "member",
    joinedAt: now,
    invitedByCodeId: invite._id,
  });

  try {
    await db.collection("teamMemberships").insertOne(membershipDoc);
  } catch (err) {
    // Undo the invite use count increment if a concurrent join won the
    // `{ worldId: 1, userId: 1 }` unique index race.
    try {
      await db
        .collection("teamInvites")
        .updateOne({ _id: invite._id, useCount: { $gt: 0 } }, { $inc: { useCount: -1 } });
    } catch (rollbackErr) {
      console.error("[teams] failed to roll back invite useCount after join race", rollbackErr);
    }

    if (err && err.code === 11000) {
      const winner = await db
        .collection("teamMemberships")
        .findOne({ worldId: team.worldId, userId: userObjectId });
      if (winner && winner.teamId.equals(team._id)) {
        return formatTeamMembershipSummary(winner, team);
      }
      throw httpError("already a member of another team on this world", 409);
    }
    throw err;
  }

  await backfillMemberCityStates(db, {
    worldId: team.worldId,
    userIdStr,
    teamId: team._id,
    allianceId: team.allianceId,
  });

  return formatTeamMembershipSummary(membershipDoc, team);
}

/**
 * Removes the caller's own membership from `teamIdRaw`.
 * - Immediately revokes caller's team/leader access and stops future reports
 *   from being tagged with `teamId`.
 * - Leaves previously tagged `cityState` snapshots intact for team leaders
 *   (per Gate 1 Decision #3).
 * - Returns `409` if the caller is the sole leader of the team (preventing
 *   unmanaged orphaned teams via self-service API).
 *
 * @param {import("mongodb").Db} db
 * @param {string} teamIdRaw
 * @param {string} userIdStr
 */
export async function leaveTeam(db, teamIdRaw, userIdStr) {
  const teamObjectId = parseObjectId(teamIdRaw, "teamId");
  const userObjectId = parseObjectId(userIdStr, "userId");
  const col = db.collection("teamMemberships");

  for (let attempt = 0; attempt < 2; attempt++) {
    const membership = await col.findOne({ userId: userObjectId, teamId: teamObjectId });
    if (!membership) {
      throw httpError("membership not found", 404);
    }

    if (membership.role === "leader") {
      const otherLeader = await col.findOne(
        { teamId: teamObjectId, role: "leader", userId: { $ne: userObjectId } },
        { projection: { _id: 1 } }
      );
      if (!otherLeader) {
        throw httpError("cannot leave as the sole team leader", 409);
      }
    }

    // Scope delete on both `_id` and observed `role` so a member concurrently
    // promoted to sole leader cannot bypass the leader guard.
    const deleted = await col.deleteOne({ _id: membership._id, role: membership.role });
    if (deleted.deletedCount === 0) {
      continue;
    }

    // Post-delete verification closes the TOCTOU window where two leaders leave
    // simultaneously: if no leader remains, restore this membership and return 409.
    if (membership.role === "leader") {
      const remainingLeader = await col.findOne(
        { teamId: teamObjectId, role: "leader" },
        { projection: { _id: 1 } }
      );
      if (!remainingLeader) {
        try {
          await col.insertOne(membership);
        } catch (err) {
          if (!err || err.code !== 11000) throw err;
        }
        throw httpError("cannot leave as the sole team leader", 409);
      }
    }

    return;
  }

  throw httpError("membership changed concurrently, please retry", 409);
}

// ============================================================================
// Operator CLI helpers (scripts/manageTeam.js)
// ============================================================================

/**
 * Creates a per-world single-alliance team and assigns its initial leader.
 *
 * @param {import("mongodb").Db} db
 * @param {{ worldId: string, allianceId: number, name: string, leaderUsername: string, createdBy?: string }} params
 */
export async function createTeamWithLeader(
  db,
  { worldId: rawWorldId, allianceId, name, leaderUsername, createdBy = "admin-cli" }
) {
  const worldId = normalizeWorldId(rawWorldId);
  if (!worldId) throw new Error("valid alphanumeric worldId is required");
  if (!Number.isSafeInteger(allianceId) || allianceId < 1) {
    throw new Error("allianceId must be a positive integer");
  }
  if (typeof name !== "string" || !name.trim()) {
    throw new Error("team name is required");
  }
  if (typeof leaderUsername !== "string" || !leaderUsername.trim()) {
    throw new Error("leader username is required");
  }

  const user = await db.collection("users").findOne({ username: leaderUsername.trim() });
  if (!user) throw new Error(`user "${leaderUsername.trim()}" not found`);

  const existingTeam = await db.collection("teams").findOne({ worldId, allianceId });
  if (existingTeam) {
    throw new Error(`team already exists for world "${worldId}" alliance ${allianceId}`);
  }

  const existingMembership = await db
    .collection("teamMemberships")
    .findOne({ worldId, userId: user._id });
  if (existingMembership) {
    throw new Error(`user "${user.username}" is already in a team on world "${worldId}"`);
  }

  const now = new Date();
  const teamDoc = TeamDocument.parse({
    worldId,
    allianceId,
    name: name.trim(),
    createdAt: now,
    createdBy,
  });
  const insertedTeam = await db.collection("teams").insertOne(teamDoc);
  const teamId = insertedTeam.insertedId;

  const membershipDoc = TeamMembershipDocument.parse({
    teamId,
    worldId,
    userId: user._id,
    role: "leader",
    joinedAt: now,
  });

  try {
    await db.collection("teamMemberships").insertOne(membershipDoc);
  } catch (err) {
    await db.collection("teams").deleteOne({ _id: teamId });
    throw err;
  }

  const backfilledCityStates = await backfillMemberCityStates(db, {
    worldId,
    userIdStr: String(user._id),
    teamId,
    allianceId,
  });

  return {
    team: {
      teamId: String(teamId),
      worldId,
      allianceId,
      name: teamDoc.name,
      createdAt: now.toISOString(),
    },
    leader: {
      username: user.username,
      role: "leader",
      joinedAt: now.toISOString(),
    },
    backfilledCityStates,
  };
}

/**
 * Adds a user to a team (if not already a member) or updates their role
 * (`"member" | "leader"`).
 *
 * @param {import("mongodb").Db} db
 * @param {{ worldId: string, allianceId: number, username: string, role: string }} params
 */
export async function setTeamMemberRole(
  db,
  { worldId: rawWorldId, allianceId, username, role }
) {
  const worldId = normalizeWorldId(rawWorldId);
  if (!worldId) throw new Error("valid alphanumeric worldId is required");
  if (!Number.isSafeInteger(allianceId) || allianceId < 1) {
    throw new Error("allianceId must be a positive integer");
  }
  const parsedRole = TeamRole.safeParse(role);
  if (!parsedRole.success) {
    throw new Error('role must be "member" or "leader"');
  }

  const team = await db.collection("teams").findOne({ worldId, allianceId });
  if (!team) {
    throw new Error(`team not found for world "${worldId}" alliance ${allianceId}`);
  }

  const user = await db.collection("users").findOne({ username: String(username || "").trim() });
  if (!user) throw new Error(`user "${username}" not found`);

  const existing = await db
    .collection("teamMemberships")
    .findOne({ worldId, userId: user._id });

  if (existing && !existing.teamId.equals(team._id)) {
    throw new Error(
      `user "${user.username}" already belongs to another team on world "${worldId}"`
    );
  }

  const now = new Date();
  let backfilledCityStates = 0;

  if (existing) {
    await db
      .collection("teamMemberships")
      .updateOne({ _id: existing._id }, { $set: { role: parsedRole.data } });
  } else {
    const membershipDoc = TeamMembershipDocument.parse({
      teamId: team._id,
      worldId,
      userId: user._id,
      role: parsedRole.data,
      joinedAt: now,
    });
    await db.collection("teamMemberships").insertOne(membershipDoc);
    backfilledCityStates = await backfillMemberCityStates(db, {
      worldId,
      userIdStr: String(user._id),
      teamId: team._id,
      allianceId,
    });
  }

  return {
    teamId: String(team._id),
    worldId,
    allianceId,
    teamName: team.name,
    username: user.username,
    role: parsedRole.data,
    created: !existing,
    backfilledCityStates,
  };
}

/**
 * Removes a user from a team via operator CLI (allowed even if sole leader).
 *
 * @param {import("mongodb").Db} db
 * @param {{ worldId: string, allianceId: number, username: string }} params
 */
export async function removeTeamMember(db, { worldId: rawWorldId, allianceId, username }) {
  const worldId = normalizeWorldId(rawWorldId);
  if (!worldId) throw new Error("valid alphanumeric worldId is required");
  if (!Number.isSafeInteger(allianceId) || allianceId < 1) {
    throw new Error("allianceId must be a positive integer");
  }

  const team = await db.collection("teams").findOne({ worldId, allianceId });
  if (!team) {
    throw new Error(`team not found for world "${worldId}" alliance ${allianceId}`);
  }

  const user = await db.collection("users").findOne({ username: String(username || "").trim() });
  if (!user) throw new Error(`user "${username}" not found`);

  const result = await db
    .collection("teamMemberships")
    .deleteOne({ teamId: team._id, userId: user._id });

  return {
    teamId: String(team._id),
    worldId,
    allianceId,
    username: user.username,
    removed: result.deletedCount > 0,
  };
}

/**
 * Lists teams and their current members for operator inspection.
 *
 * @param {import("mongodb").Db} db
 * @param {{ worldId?: string }} [options]
 */
export async function listTeamsAdmin(db, { worldId: rawWorldId } = {}) {
  const filter = {};
  if (rawWorldId !== undefined) {
    const worldId = normalizeWorldId(rawWorldId);
    if (!worldId) throw new Error("valid alphanumeric worldId is required");
    filter.worldId = worldId;
  }

  const teams = await db
    .collection("teams")
    .find(filter)
    .sort({ worldId: 1, allianceId: 1 })
    .toArray();
  if (teams.length === 0) return [];

  const teamIds = teams.map((t) => t._id);
  const memberships = await db
    .collection("teamMemberships")
    .find({ teamId: { $in: teamIds } })
    .toArray();

  const userIds = [...new Set(memberships.map((m) => String(m.userId)))].map(
    (id) => new ObjectId(id)
  );
  const users =
    userIds.length > 0
      ? await db
          .collection("users")
          .find({ _id: { $in: userIds } }, { projection: { username: 1 } })
          .toArray()
      : [];
  const usernamesById = new Map(users.map((u) => [String(u._id), u.username]));

  const membersByTeam = new Map();
  for (const m of memberships) {
    const key = String(m.teamId);
    let list = membersByTeam.get(key);
    if (!list) {
      list = [];
      membersByTeam.set(key, list);
    }
    list.push({
      username: usernamesById.get(String(m.userId)) || String(m.userId),
      role: m.role,
      joinedAt: new Date(m.joinedAt).toISOString(),
    });
  }

  return teams.map((t) => ({
    teamId: String(t._id),
    worldId: t.worldId,
    allianceId: t.allianceId,
    name: t.name,
    createdAt: new Date(t.createdAt).toISOString(),
    members: (membersByTeam.get(String(t._id)) || []).sort(
      (a, b) => (a.role === b.role ? a.username.localeCompare(b.username) : a.role === "leader" ? -1 : 1)
    ),
  }));
}
