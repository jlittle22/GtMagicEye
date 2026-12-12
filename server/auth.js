import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { getDb } from './db.js';
import { UserDocument } from './database/userDocument.js';

const SALT_ROUNDS = 10;

/**
 * @param {string} message
 * @param {number} status
 * @returns {Error & { status: number }}
 */
function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

// Explicit allowlist (not a spread-minus-passwordHash): keeps any future
// sensitive field off the JWT by default, and covers documents created
// before a field like `approvedAt` existed, which won't have it stored at
// all (schema defaults only apply on insert, not retroactively).
//
// Shared by loginUser and the /api/consent routes — anywhere a claim baked
// into the token (namely consentedAt) changes, the fix is to mint a fresh
// token reflecting the new state rather than leave the client holding one
// with a stale claim.
export function signUserToken(user) {
  const safeUser = {
    _id: user._id,
    username: user.username,
    approvedAt: user.approvedAt ?? null,
    createdAt: user.createdAt,
    consentedAt: user.consentedAt ?? null,
    consentedPolicyVersion: user.consentedPolicyVersion ?? null,
  };

  // TODO: revisit claims + expiry once auth requirements are finalized.
  return jwt.sign(safeUser, process.env.JWT_SECRET, { expiresIn: '7d' });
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

  await users.updateOne({ _id: user._id }, { $set: { lastLoggedInAt: new Date() } });

  return signUserToken(user);
}
