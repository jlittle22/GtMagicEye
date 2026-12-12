// In-memory, single-instance store bridging the login page (which has the
// token) and the polling Grepolis tab (which doesn't share an origin with
// it, so postMessage/localStorage can't cross that gap reliably — see COOP).
const sessions = new Map(); // sessionId -> { token, expiresAt }
export const TTL_MS = 5 * 60 * 1000;
export const MAX_SESSIONS = 1000;

export function sweepExpiredSessions(now = Date.now()) {
  for (const [id, entry] of sessions) {
    if (now > entry.expiresAt) sessions.delete(id);
  }
}

export function storeSessionToken(sessionId, token) {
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
  sessions.set(sessionId, { token, expiresAt: now + TTL_MS });
}

// Single-use: deletes the entry once a token is actually handed back, so a
// guessed/leaked sessionId can't be replayed after the real client consumes it.
export function consumeSessionToken(sessionId) {
  const entry = sessions.get(sessionId);
  if (!entry) return null;

  sessions.delete(sessionId);
  if (Date.now() > entry.expiresAt) return null;
  return entry.token;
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
