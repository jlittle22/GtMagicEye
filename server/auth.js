import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { getDb } from './db.js';
import { UserDocument } from './database/userDocument.js';
import { RefreshTokenDocument } from './database/refreshTokenDocument.js';

const SALT_ROUNDS = 10;

export const ACCESS_TOKEN_TTL = '1h';
export const REFRESH_INACTIVITY_DAYS = 90;
export const REFRESH_INACTIVITY_MS = REFRESH_INACTIVITY_DAYS * 24 * 60 * 60 * 1000;
export const REFRESH_MAX_LIFETIME_DAYS = 365;
export const REFRESH_MAX_LIFETIME_MS = REFRESH_MAX_LIFETIME_DAYS * 24 * 60 * 60 * 1000;
export const REFRESH_ROTATION_GRACE_MS = 10 * 1000;
export const MAX_SESSIONS_PER_USER = 20;

/**
 * @param {string} message
 * @param {number} status
 * @returns {Error & { status: number }}
 */
function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

export function generateRefreshToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * @param {string} rawToken
 * @returns {string}
 */
export function hashRefreshToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

// Explicit allowlist (not a spread-minus-passwordHash): keeps any future
// sensitive field off the JWT by default, and covers documents created
// before a field like `approvedAt` existed, which won't have it stored at
// all (schema defaults only apply on insert, not retroactively).
//
// Shared by loginUser, refreshUserSession, and the /api/consent routes —
// anywhere a claim baked into the token (namely consentedAt) changes, minting
// a fresh token keeps client-decoded claims truthful without a re-login.
export function signUserToken(user) {
  const safeUser = {
    _id: user._id,
    username: user.username,
    approvedAt: user.approvedAt ?? null,
    createdAt: user.createdAt,
    consentedAt: user.consentedAt ?? null,
    consentedPolicyVersion: user.consentedPolicyVersion ?? null,
  };

  return jwt.sign(safeUser, process.env.JWT_SECRET, { expiresIn: ACCESS_TOKEN_TTL });
}

export async function registerUser(username, password) {
  const users = getDb().collection('users');

  const existing = await users.findOne({ username });
  if (existing) {
    throw httpError('username already taken', 409);
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const doc = UserDocument.parse({ username, passwordHash, createdAt: new Date() });
  await users.insertOne(doc);
}

/**
 * Creates a new hashed refresh-token session for `userId` and enforces the
 * per-user concurrency cap by evicting the oldest sessions by `lastUsedAt`.
 *
 * @param {import('mongodb').ObjectId} userId
 * @param {Date} [now]
 * @returns {Promise<string>}
 */
export async function createRefreshSession(userId, now = new Date()) {
  const col = getDb().collection('refreshTokens');
  const rawToken = generateRefreshToken();
  const maxExpiresAt = new Date(now.getTime() + REFRESH_MAX_LIFETIME_MS);
  const expiresAt = new Date(
    Math.min(now.getTime() + REFRESH_INACTIVITY_MS, maxExpiresAt.getTime())
  );

  const doc = RefreshTokenDocument.parse({
    userId,
    familyId: crypto.randomUUID(),
    tokenHash: hashRefreshToken(rawToken),
    createdAt: now,
    lastUsedAt: now,
    expiresAt,
    maxExpiresAt,
  });

  await col.insertOne(doc);

  const overflow = await col
    .find({ userId }, { projection: { _id: 1 } })
    .sort({ lastUsedAt: -1 })
    .skip(MAX_SESSIONS_PER_USER)
    .toArray();

  if (overflow.length > 0) {
    await col.deleteMany({ _id: { $in: overflow.map((d) => d._id) } });
  }

  return rawToken;
}

export async function loginUser(username, password) {
  const users = getDb().collection('users');

  const user = await users.findOne({ username });
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    throw httpError('invalid credentials', 401);
  }

  // Checked after the password compare (not before) so a wrong-password
  // attempt on a banned username still just gets "invalid credentials",
  // not a signal that the account exists and is banned.
  if (user.bannedSince) {
    throw httpError('account banned', 403);
  }

  const now = new Date();
  await users.updateOne({ _id: user._id }, { $set: { lastLoggedInAt: now } });

  const refreshToken = await createRefreshSession(user._id, now);
  return { token: signUserToken(user), refreshToken };
}

/**
 * Exchanges a valid refresh token for a fresh short-lived access JWT and a
 * newly rotated refresh token, sliding `expiresAt` forward up to `maxExpiresAt`.
 *
 * - Replaying a rotated token within `REFRESH_ROTATION_GRACE_MS` returns 409
 *   (safe multi-tab race signal without revoking the session family).
 * - Replaying a rotated token after the grace window revokes the session family
 *   immediately and returns 401.
 * - Banned accounts have all their refresh sessions revoked and receive 403.
 * - Consent status is NOT checked here so unconsented/outdated-policy accounts
 *   can obtain a fresh JWT to complete POST /api/consent (while data routes
 *   continue enforcing 428 via requireAuth).
 *
 * @param {string} rawRefreshToken
 * @param {Date} [now]
 * @returns {Promise<{ token: string, refreshToken: string }>}
 */
export async function refreshUserSession(rawRefreshToken, now = new Date()) {
  if (typeof rawRefreshToken !== 'string' || !rawRefreshToken) {
    throw httpError('refreshToken is required', 400);
  }

  const db = getDb();
  const col = db.collection('refreshTokens');
  const tokenHash = hashRefreshToken(rawRefreshToken);

  const session = await col.findOne({ tokenHash });
  if (!session) {
    const rotated = await col.findOne({ previousTokenHash: tokenHash });
    if (rotated) {
      const elapsedMs = rotated.rotatedAt ? now.getTime() - rotated.rotatedAt.getTime() : Infinity;
      // Do not enforce `elapsedMs >= 0`: normal NTP skew (tens of ms) between
      // Cloud Run instances can place `now` slightly before `rotatedAt` on a
      // legitimate concurrent multi-tab race.
      if (elapsedMs <= REFRESH_ROTATION_GRACE_MS) {
        throw httpError('token recently rotated', 409);
      }
      // Confirmed replay after grace window: revoke the entire session family.
      await col.deleteOne({ _id: rotated._id });
    }
    throw httpError('invalid or expired refresh token', 401);
  }

  if (
    session.expiresAt.getTime() <= now.getTime() ||
    session.maxExpiresAt.getTime() <= now.getTime()
  ) {
    await col.deleteOne({ _id: session._id });
    throw httpError('invalid or expired refresh token', 401);
  }

  const user = await db.collection('users').findOne({ _id: session.userId });
  if (!user) {
    await col.deleteOne({ _id: session._id });
    throw httpError('invalid or expired refresh token', 401);
  }

  if (user.bannedSince) {
    await col.deleteMany({ userId: user._id });
    throw httpError('account banned', 403);
  }

  const nextRefreshToken = generateRefreshToken();
  const nextTokenHash = hashRefreshToken(nextRefreshToken);
  const nextExpiresAt = new Date(
    Math.min(now.getTime() + REFRESH_INACTIVITY_MS, session.maxExpiresAt.getTime())
  );

  // Atomic rotation: filter on both `_id` and current `tokenHash` so two
  // concurrent requests with the same token cannot mint divergent rotations.
  const result = await col.updateOne(
    { _id: session._id, tokenHash },
    {
      $set: {
        previousTokenHash: tokenHash,
        tokenHash: nextTokenHash,
        rotatedAt: now,
        lastUsedAt: now,
        expiresAt: nextExpiresAt,
      },
    }
  );

  if (result.modifiedCount !== 1) {
    throw httpError('token recently rotated', 409);
  }

  try {
    await db.collection('users').updateOne({ _id: user._id }, { $set: { lastLoggedInAt: now } });
  } catch (err) {
    console.error('[server] failed to update lastLoggedInAt on refresh', err);
  }

  return { token: signUserToken(user), refreshToken: nextRefreshToken };
}
