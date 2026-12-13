import { decodeJwtPayload } from './jwt.js';

const TOKEN_STORAGE_KEY = 'gt_auth_token';
const REFRESH_TOKEN_STORAGE_KEY = 'gt_refresh_token';
const REFRESH_LOCK_NAME = 'gt_auth_refresh';

// Proactively refresh slightly before JWT `exp` so routine hourly renewals
// succeed without generating 401 errors in browser console/network logs.
export const ACCESS_TOKEN_REFRESH_SKEW_MS = 60 * 1000;

function readStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore storage failures (e.g. private browsing)
  }
}

function removeStorage(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore storage failures (e.g. private browsing)
  }
}

export const getStoredToken = () => readStorage(TOKEN_STORAGE_KEY);
export const setStoredToken = (token) => writeStorage(TOKEN_STORAGE_KEY, token);
export const clearStoredToken = () => removeStorage(TOKEN_STORAGE_KEY);

export const getStoredRefreshToken = () => readStorage(REFRESH_TOKEN_STORAGE_KEY);
export const setStoredRefreshToken = (token) => writeStorage(REFRESH_TOKEN_STORAGE_KEY, token);
export const clearStoredRefreshToken = () => removeStorage(REFRESH_TOKEN_STORAGE_KEY);

/**
 * Stores the access JWT and optional refresh token in localStorage (zero cookies).
 * @param {{ token: string, refreshToken?: string | null }} auth
 */
export function setStoredAuth({ token, refreshToken }) {
  if (token) setStoredToken(token);
  if (typeof refreshToken === 'string' && refreshToken) setStoredRefreshToken(refreshToken);
  else if (refreshToken === null) clearStoredRefreshToken();
}

export function clearStoredAuth() {
  clearStoredToken();
  clearStoredRefreshToken();
}

export function hasCurrentTokenShape(token) {
  const payload = decodeJwtPayload(token);
  return !!payload && 'consentedAt' in payload && 'consentedPolicyVersion' in payload;
}

/**
 * Returns true if `token` is missing, malformed, or carries a numeric JWT `exp`
 * claim within `skewMs` of expiring. Tokens without an `exp` claim return false
 * so synthetic test tokens without `exp` are not treated as expired.
 *
 * @param {string | null} token
 * @param {number} [skewMs]
 */
export function isTokenExpiringSoon(token, skewMs = ACCESS_TOKEN_REFRESH_SKEW_MS) {
  const payload = token ? decodeJwtPayload(token) : null;
  if (!payload) return true;
  return typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now() + skewMs;
}

export function generateSessionId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  return `sess-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

// Polls the server for tokens stashed under sessionId by the login page.
// Cross-tab handoff can't rely on window.opener/postMessage here since
// browsers isolate popups from cross-origin openers by default (COOP), which
// silently nulls window.opener even for a real user-clicked target="_blank"
// link — this sidesteps that entirely via the server as an intermediary.
export async function pollForSession(
  apiBase,
  sessionId,
  { intervalMs = 1500, timeoutMs = 5 * 60 * 1000 } = {}
) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const res = await fetch(`${apiBase}/api/auth/session/${encodeURIComponent(sessionId)}`);
    if (res.ok) {
      const data = await res.json();
      return {
        token: data.token,
        refreshToken: typeof data.refreshToken === 'string' ? data.refreshToken : null,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error('login timed out');
}

export async function pollForToken(apiBase, sessionId, options = {}) {
  return (await pollForSession(apiBase, sessionId, options)).token;
}

function readFreshStoredToken(failedAccessToken) {
  const token = getStoredToken();
  return token &&
    token !== failedAccessToken &&
    hasCurrentTokenShape(token) &&
    !isTokenExpiringSoon(token)
    ? token
    : null;
}

/**
 * Runs `fn` under a cross-tab Web Lock when available so concurrent Grepolis
 * tabs on the same world origin serialize refresh-token rotation cleanly.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withCrossTabRefreshLock(fn) {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
  if (locks && typeof locks.request === 'function') {
    try {
      return await locks.request(REFRESH_LOCK_NAME, fn);
    } catch {
      // Strict privacy profiles may reject Web Locks with SecurityError; fall
      // back to in-tab execution (server 10s grace window still protects races).
    }
  }
  return await fn();
}

/** @typedef {'refreshed' | 'unauthorized' | 'banned' | 'no_refresh_token' | 'transient_error'} RefreshStatus */
/** @type {Promise<{ status: RefreshStatus, token: string | null }> | null} */
let pendingRefresh = null;

/**
 * Single-flight silent session renewal (deduplicated within the tab and
 * serialized across tabs on the same origin via Web Locks).
 *
 * @param {string} apiBase
 * @param {{ failedAccessToken?: string | null }} [options]
 * @returns {Promise<{ status: RefreshStatus, token: string | null }>}
 */
export function refreshStoredSession(apiBase, { failedAccessToken = null } = {}) {
  if (!pendingRefresh) {
    pendingRefresh = withCrossTabRefreshLock(async () => {
      const alreadyFresh = readFreshStoredToken(failedAccessToken);
      if (alreadyFresh) return { status: /** @type {const} */ ('refreshed'), token: alreadyFresh };

      const currentRefreshToken = getStoredRefreshToken();
      if (!currentRefreshToken) {
        return { status: /** @type {const} */ ('no_refresh_token'), token: null };
      }

      let res;
      try {
        res = await fetch(`${apiBase}/api/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: currentRefreshToken }),
        });
      } catch {
        return { status: /** @type {const} */ ('transient_error'), token: null };
      }

      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (!data?.token || typeof data.refreshToken !== 'string' || !data.refreshToken) {
          return { status: /** @type {const} */ ('transient_error'), token: null };
        }
        setStoredAuth({ token: data.token, refreshToken: data.refreshToken });
        return { status: /** @type {const} */ ('refreshed'), token: data.token };
      }

      // Multi-tab race without Web Locks: another tab rotated within the 10s
      // server grace window. Re-read localStorage without clearing tokens.
      if (res.status === 409) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const latest = readFreshStoredToken(failedAccessToken);
        return latest
          ? { status: /** @type {const} */ ('refreshed'), token: latest }
          : { status: /** @type {const} */ ('transient_error'), token: null };
      }

      if (res.status === 403) {
        clearStoredAuth();
        return { status: /** @type {const} */ ('banned'), token: null };
      }

      if (res.status === 401 || res.status === 400) {
        // If a sibling tab completed a fresh login while this refresh was in
        // flight, adopt its fresh token instead of clobbering it or opening a
        // redundant login modal.
        if (getStoredRefreshToken() !== currentRefreshToken) {
          const sibling = readFreshStoredToken(failedAccessToken);
          if (sibling) return { status: /** @type {const} */ ('refreshed'), token: sibling };
        } else {
          clearStoredAuth();
        }
        return { status: /** @type {const} */ ('unauthorized'), token: null };
      }

      return { status: /** @type {const} */ ('transient_error'), token: null };
    }).finally(() => {
      pendingRefresh = null;
    });
  }

  return pendingRefresh;
}
