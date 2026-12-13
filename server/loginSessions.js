// In-memory, single-instance store bridging the login page (which has the
// tokens) and the polling Grepolis tab (which doesn't share an origin with
// it, so postMessage/localStorage can't cross that gap reliably — see COOP).
const sessions = new Map(); // sessionId -> { token, refreshToken, expiresAt }
export const TTL_MS = 5 * 60 * 1000;
export const MAX_SESSIONS = 1000;

export function sweepExpiredSessions(now = Date.now()) {
  for (const [id, entry] of sessions) {
    if (now > entry.expiresAt) sessions.delete(id);
  }
}

/**
 * @param {string} sessionId
 * @param {string} token
 * @param {string | null} [refreshToken]
 */
export function storeSessionToken(sessionId, token, refreshToken = null) {
  const now = Date.now();
  // Refresh insertion order if updating an existing sessionId so LRU/FIFO
  // eviction below always targets the oldest untouched session.
  if (sessions.has(sessionId)) {
    sessions.delete(sessionId);
  } else if (sessions.size >= MAX_SESSIONS) {
    sweepExpiredSessions(now);
    while (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      sessions.delete(oldestKey);
    }
  }
  sessions.set(sessionId, {
    token,
    refreshToken: refreshToken || null,
    expiresAt: now + TTL_MS,
  });
}

// Single-use: deletes the entry once tokens are actually handed back, so a
// guessed/leaked sessionId can't be replayed after the real client consumes it.
/**
 * @param {string} sessionId
 * @returns {{ token: string, refreshToken?: string } | null}
 */
export function consumeSessionData(sessionId) {
  const entry = sessions.get(sessionId);
  if (!entry) return null;

  sessions.delete(sessionId);
  if (Date.now() > entry.expiresAt) return null;
  return entry.refreshToken
    ? { token: entry.token, refreshToken: entry.refreshToken }
    : { token: entry.token };
}

/**
 * Backwards-compatible wrapper returning only the access token string.
 * @param {string} sessionId
 * @returns {string | null}
 */
export function consumeSessionToken(sessionId) {
  const data = consumeSessionData(sessionId);
  return data ? data.token : null;
}

export function getSessionCount() {
  return sessions.size;
}

export function clearAllSessions() {
  sessions.clear();
}

setInterval(() => {
  sweepExpiredSessions();
}, 60 * 1000).unref();
