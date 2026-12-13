import { Logger } from "./logger.js";
import { ReportPayload } from "../shared/payload.js";
import { reportContentSignature } from "../shared/reportDedup.js";
import { CURRENT_POLICY_VERSION } from "../shared/policy.js";
import {
  getStoredToken,
  setStoredToken,
  getStoredRefreshToken,
  setStoredAuth,
  hasCurrentTokenShape,
  isTokenExpiringSoon,
  generateSessionId,
  pollForSession,
  refreshStoredSession,
} from "./auth.js";
import { showLoginLink, hideLoginLink } from "./ui/loginPrompt.js";
import { showConsentPrompt } from "./ui/consentPrompt.js";
import { decodeJwtPayload } from "./jwt.js";
import {
  hasDeclinedConsentThisSession,
  setDeclinedConsentThisSession,
} from "./consentApi.js";
import {
  injectSettingsButton,
  injectCityReportButton,
  setAuthWarningVisible,
  injectStaleIndicator,
  removeStaleIndicator,
  setStaleIndicatorState,
  openSettingsPanel,
  setUpcomingPolicyNotice,
} from "./ui/settingsMenu.js";
import {
  showCityReportWindow,
  refreshCityReportWindowIfOpen,
  isCityReportWindowOpen,
} from "./ui/cityReportWindow.js";
import { FEATURE_FLAGS } from "./featureFlags.js";
import {
  watchDefenseHeader,
  readCurrentCityTroops,
  readCurrentCityName,
  readCityDefenseBreakdown,
  readWorldId,
  flashIndexButtonSuccess,
  registerSpamClick,
  resetSpamMeter,
  injectTownIndicator,
  watchTownName,
  setTownIndicatorState,
  watchTownGroupsList,
  setStaleIndicatorsEnabled,
} from "./ui/troopIndexer.js";
import { CURATOR, watchAdvisor } from "./gameAdvisors.js";

const logger = new Logger("main");
const bootStartMs = typeof performance !== "undefined" ? performance.now() : 0;

// __API_BASE__ is injected at build time from config.cjs (see build.cjs).
const API_BASE = __API_BASE__;

// Shared by every authenticated request: attaches the stored token, and on
// a 401 shows the login modal, polls until the popup reports a token, then
// retries once with it. Returns null (rather than a Response) if the user
// never completes login, so callers can short-circuit without also having
// to special-case a 401 Response.
//
// Concurrent 401s (e.g. the town indicator re-checking on a city switch
// while the startup check is still pending login) share one pendingLogin
// promise instead of each opening their own session/poll loop — only the
// first shows a login link at all, since showLoginLink is itself a no-op
// while one is already showing. pendingLoginUrl is kept alongside it so the
// auth-warning indicator's click handler (promptLogin, below) can re-show
// the same modal if the user closed it without finishing.
let pendingLogin = null;
let pendingLoginUrl = null;
// Tab-scoped suppression after a 403 ban response so subsequent city switches
// (checkCityStaleness) do not pop the login modal in a loop. Cleared only if
// the user explicitly clicks the toolbar "!" warning and completes a new login.
let accountBannedThisSession = false;

// Reuses the same "!" toolbar marker for blocking auth/consent states —
// declined consent, banned account, or not logged in.
function refreshAuthWarningIndicator() {
  if (hasDeclinedConsentThisSession()) {
    setAuthWarningVisible(
      true,
      openSettingsPanel,
      "Data collection declined this session — click to reconsider",
    );
    return;
  }

  if (accountBannedThisSession) {
    setAuthWarningVisible(
      true,
      promptLogin,
      "Account banned — click to log in with another account",
    );
    return;
  }

  setAuthWarningVisible(!getStoredToken() && !getStoredRefreshToken(), promptLogin);
}

// Only pops the modal open when a *new* login attempt starts — concurrent
// internal 401s reuse the poll already in flight without reopening a modal
// the user may have deliberately closed. Reopening on demand is what
// promptLogin (the indicator's click handler) is for instead.
function ensureLoginInFlight() {
  if (!pendingLogin) {
    logger.warn("auth required, showing login link");
    const sessionId = generateSessionId();
    pendingLoginUrl = `${API_BASE}/login?session=${encodeURIComponent(sessionId)}`;
    showLoginLink(pendingLoginUrl);

    pendingLogin = pollForSession(API_BASE, sessionId)
      .then((session) => {
        accountBannedThisSession = false;
        setStoredAuth(session);
        return session.token;
      })
      .catch((err) => {
        logger.error("login failed or timed out", err);
        return null;
      })
      .finally(() => {
        hideLoginLink();
        pendingLogin = null;
        pendingLoginUrl = null;
        refreshAuthWarningIndicator();
      });
  }

  return pendingLogin;
}

// Click handler for the auth-warning indicator (only ever visible while
// unauthenticated): re-shows the modal for whatever login attempt is
// already running, or starts a fresh one if none is.
function promptLogin() {
  if (pendingLoginUrl) {
    showLoginLink(pendingLoginUrl);
  } else {
    ensureLoginInFlight();
  }
}

// Concurrent callers (e.g. the town indicator re-checking on a city switch
// while the startup check is still pending) share one in-flight prompt
// rather than each popping their own — same reasoning as pendingLogin above.
let pendingConsent = null;

// Prompts, and on acceptance POSTs the acceptance to the server (which
// itself carries no game data — just the Authorization header) and stores
// the freshly reissued token the server hands back. Falls back to a real
// re-login if the POST 401s, which covers a token minted before consentedAt
// existed on the JWT and so fails the server's stricter shape check.
async function requestConsent(token, { isUpdate = false, policyVersion = CURRENT_POLICY_VERSION } = {}) {
  const accepted = await showConsentPrompt({ isUpdate, policyVersion });
  if (!accepted) {
    logger.warn("consent declined, not sending data for the rest of this session");
    setDeclinedConsentThisSession(true);
    refreshAuthWarningIndicator();
    return null;
  }

  const postConsent = (t) =>
    fetch(`${API_BASE}/api/consent`, {
      method: "POST",
      headers: { Authorization: `Bearer ${t}` },
    });

  try {
    let res = await postConsent(token);

    if (res.status === 401) {
      const refreshed = await refreshStoredSession(API_BASE, { failedAccessToken: token });
      if (refreshed.status === "banned") {
        accountBannedThisSession = true;
        refreshAuthWarningIndicator();
        return null;
      }
      refreshAuthWarningIndicator();
      if (refreshed.status === "refreshed" && refreshed.token) {
        token = refreshed.token;
      } else if (refreshed.status === "transient_error") {
        return null;
      } else {
        token = await ensureLoginInFlight();
        if (!token) return null;
      }
      res = await postConsent(token);
    }

    if (!res.ok) {
      logger.error("failed to record consent", res.status);
      return null;
    }

    const data = await res.json();
    setStoredToken(data.token);
    setDeclinedConsentThisSession(false);
    return data.token;
  } catch (err) {
    logger.error("failed to record consent", err);
    return null;
  }
}

// Gate every request that would carry game data behind explicit, in-script
// opt-in for CURRENT_POLICY_VERSION — nothing (troop counts, support details,
// player/city/alliance IDs) is sent until this resolves with a token. Trusts
// the token's own consentedAt + consentedPolicyVersion claims to skip
// re-prompting on every call (a UX shortcut — the server re-checks the real
// DB values on every request regardless), except when forcePrompt is set:
// that's used after the server itself returns 428 (consent withdrawn or a
// material policy update took effect).
function ensureConsentInFlight(
  token,
  { forcePrompt = false, isUpdate = false, policyVersion = CURRENT_POLICY_VERSION } = {},
) {
  const payload = decodeJwtPayload(token);
  if (
    !forcePrompt &&
    payload?.consentedAt &&
    payload?.consentedPolicyVersion === CURRENT_POLICY_VERSION
  ) {
    return Promise.resolve(token);
  }

  const updatePrompt =
    isUpdate ||
    Boolean(payload?.consentedAt && payload?.consentedPolicyVersion !== CURRENT_POLICY_VERSION);

  if (!pendingConsent) {
    pendingConsent = requestConsent(token, { isUpdate: updatePrompt, policyVersion }).finally(
      () => {
        pendingConsent = null;
      },
    );
  }

  return pendingConsent;
}

async function resolveAccessTokenAfterFailure(failedAccessToken) {
  const refreshed = await refreshStoredSession(API_BASE, { failedAccessToken });
  if (refreshed.status === "banned") {
    accountBannedThisSession = true;
    refreshAuthWarningIndicator();
    logger.warn("account banned; cleared stored auth");
    return null;
  }
  refreshAuthWarningIndicator();
  if (refreshed.status === "refreshed" && refreshed.token) {
    return refreshed.token;
  }
  if (refreshed.status === "transient_error") {
    logger.warn("token refresh failed transiently; keeping session");
    return null;
  }
  return await ensureLoginInFlight();
}

export async function authenticatedFetch(makeRequest) {
  // A decline is scoped to this session (see setDeclinedConsentThisSession)
  // and means the script is fully disabled until a new one starts — no
  // requests at all, not even a login check, rather than re-prompting.
  if (hasDeclinedConsentThisSession() || accountBannedThisSession) return null;

  let token = getStoredToken();
  const hasRefresh = Boolean(getStoredRefreshToken());

  if (!token || !hasCurrentTokenShape(token)) {
    token = hasRefresh
      ? await resolveAccessTokenAfterFailure(token)
      : await ensureLoginInFlight();
    if (!token) return null;
  } else if (hasRefresh && isTokenExpiringSoon(token)) {
    // Proactive renewal avoids routine 401 console/network noise once the
    // short-lived access token approaches or passes its 1h expiry.
    token = await resolveAccessTokenAfterFailure(token);
    if (!token) return null;
  }

  token = await ensureConsentInFlight(token);
  if (!token) return null;

  let res = await makeRequest(token);

  if (res.status === 403) {
    accountBannedThisSession = true;
    refreshAuthWarningIndicator();
    return res;
  }

  if (res.status === 401) {
    token = await resolveAccessTokenAfterFailure(token);
    if (!token) return null;

    token = await ensureConsentInFlight(token);
    if (!token) return null;

    res = await makeRequest(token);
  }

  if (res.status === 403) {
    accountBannedThisSession = true;
    refreshAuthWarningIndicator();
    return res;
  }

  if (res.status === 428) {
    const body = await res.json().catch(() => ({}));
    token = await ensureConsentInFlight(token, {
      forcePrompt: true,
      isUpdate: body.reason === "policy_updated",
      policyVersion: body.policyVersion || CURRENT_POLICY_VERSION,
    });
    if (!token) return null;

    res = await makeRequest(token);
  }

  return res;
}

function postReports(payload, token) {
  return fetch(`${API_BASE}/api/reports`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });
}

export async function sendReports(reports) {
  const payload = ReportPayload.parse({
    scriptVersion: "0.1.0",
    reports,
  });

  const res = await authenticatedFetch((token) => postReports(payload, token));

  if (!res || !res.ok) {
    if (res) logger.error("failed to send reports", res.status);
    return false;
  }

  logger.log(`sent ${reports.length} report(s)`);
  return true;
}

function getLastReportTime(cityId, worldId, token) {
  const params = new URLSearchParams({ cityId: String(cityId), worldId });
  return fetch(`${API_BASE}/api/reports/last?${params}`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
}

// People flip through cities a lot, often revisiting one within seconds —
// a short client-side cache avoids a network round trip for every single
// switch. The staleness threshold this feeds into is measured in days, so
// a minute of slack here is a non-issue.
const LAST_REPORT_CACHE_TTL_MS = 60 * 1000;
const lastReportCache = new Map(); // `${worldId}:${cityId}` -> { value, expiresAt }

function lastReportCacheKey(cityId, worldId) {
  return `${worldId}:${cityId}`;
}

// Also used to prime the cache right after a successful index, so switching
// away and back within the TTL doesn't show a stale pre-index value.
function cacheLastReportTime(cityId, worldId, value) {
  lastReportCache.set(lastReportCacheKey(cityId, worldId), {
    value,
    expiresAt: Date.now() + LAST_REPORT_CACHE_TTL_MS,
  });
}

export async function fetchLastReportTime(cityId, worldId) {
  const key = lastReportCacheKey(cityId, worldId);
  const cached = lastReportCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const res = await authenticatedFetch((token) =>
    getLastReportTime(cityId, worldId, token),
  );

  if (!res || !res.ok) {
    if (res) logger.error("failed to fetch last report time", res.status);
    return null; // not cached — a failure shouldn't stick around for a minute
  }

  const data = await res.json();
  const value = data.lastReportedAt ? new Date(data.lastReportedAt) : null;
  cacheLastReportTime(cityId, worldId, value);
  return value;
}

function getCityState(cityId, worldId, token) {
  const params = new URLSearchParams({ cityId: String(cityId), worldId });
  return fetch(`${API_BASE}/api/reports/cityState?${params}`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
}

// Not cached like fetchLastReportTime — this backs an on-demand button click,
// not a background poll, so there's no repeated-call volume to save.
export async function fetchCityState(cityId, worldId) {
  const res = await authenticatedFetch((token) => getCityState(cityId, worldId, token));

  if (!res || !res.ok) {
    if (res) logger.error("failed to fetch city state", res.status);
    return null;
  }

  const data = await res.json();
  return {
    troops: data.troops,
    lastReportedAt: data.lastReportedAt ? new Date(data.lastReportedAt) : null,
  };
}

// Session-scoped tally of distinct cities currently believed stale, keyed
// the same way as lastReportCache so revisiting a city (however many times)
// only ever counts its current state once. Storing explicit booleans (not
// just "seen" membership) is what lets a fresh->stale or stale->fresh
// transition be detected — a plain Set could dedupe but couldn't tell "no
// change" from "first time confirmed fresh".
const cityStaleness = new Map(); // `${worldId}:${cityId}` -> boolean
let staleCityCount = 0;

// Whether the staleness UI is currently live — see setStalenessUiEnabled at
// the bottom of this file. The tally keeps being maintained either way, so
// it's accurate the moment the UI is allowed back.
let stalenessUiEnabled = false;

function registerCityStaleness(cityId, worldId, isStale) {
  const key = lastReportCacheKey(cityId, worldId);
  const wasStale = cityStaleness.get(key);
  if (wasStale === isStale) return;

  cityStaleness.set(key, isStale);

  if (isStale && !wasStale) {
    staleCityCount += 1;
  } else if (!isStale && wasStale) {
    staleCityCount -= 1;
  }

  if (stalenessUiEnabled) {
    setStaleIndicatorState(cityStaleness.size, staleCityCount);
  }
}

// Updates everything that should reflect "this city's data is current as
// of right now" — used both after a real submit and after a client-side
// deduped skip, since in both cases the city genuinely is up to date.
// Optimistic (client clock, no re-fetch) like the rest of this function —
// same instant-feedback reasoning as flashIndexButtonSuccess.
function markCityFresh(cityId, worldId, troops) {
  const now = new Date();
  const isStale = setTownIndicatorState(now);
  cacheLastReportTime(cityId, worldId, now);
  registerCityStaleness(cityId, worldId, isStale);
  refreshCityReportWindowIfOpen({ troops, lastReportedAt: now });
}

// Same-session, client-side half of dedup: if the troop/support content is
// unchanged since the last thing actually submitted for this city, skip
// the network call entirely rather than round-tripping just to have the
// server (which does its own signature check) discard it. Reuses the same
// TTL as lastReportCache — the window doesn't need to be its own knob.
const lastSubmittedSignature = new Map(); // `${worldId}:${cityId}` -> { signature, expiresAt }

function isDuplicateSubmission(
  cityId,
  worldId,
  troops,
  supportTroops,
  supportDetails,
) {
  const cached = lastSubmittedSignature.get(
    lastReportCacheKey(cityId, worldId),
  );
  if (!cached || cached.expiresAt <= Date.now()) return false;
  return (
    cached.signature ===
    reportContentSignature({ troops, supportTroops, supportDetails })
  );
}

function rememberSubmission(
  cityId,
  worldId,
  troops,
  supportTroops,
  supportDetails,
) {
  lastSubmittedSignature.set(lastReportCacheKey(cityId, worldId), {
    signature: reportContentSignature({
      troops,
      supportTroops,
      supportDetails,
    }),
    expiresAt: Date.now() + LAST_REPORT_CACHE_TTL_MS,
  });
}

function indexCurrentCity() {
  let troops = readCurrentCityTroops();
  if (!troops) {
    logger.warn("units box not found, nothing to index");
    return;
  }

  const worldId = readWorldId();
  if (!worldId) {
    logger.warn("could not parse world id from hostname, nothing to index");
    return;
  }

  const cityId = window.Game && window.Game.townId;
  if (!cityId) {
    logger.warn("Game.townId not available, cityId will be wrong");
  }

  const cityName = readCurrentCityName();
  if (!cityName) {
    logger.warn(
      ".town_name_area .town_name not found, cityName will be omitted",
    );
  }

  // Not every player is in an alliance, so a missing value here isn't a
  // warning-worthy failure the way a missing cityId/cityName would be.
  const allianceId = window.Game && window.Game.alliance_id;

  const playerId = window.Game && window.Game.player_id;
  const playerName = window.Game && window.Game.player_name;

  let supportTroops;
  let supportDetails;
  const breakdown = readCityDefenseBreakdown();
  if (breakdown) {
    troops = breakdown.native;
    supportTroops = breakdown.support;
    supportDetails = breakdown.supportDetails;
  } else {
    logger.warn("Agora Defense tab is not open, sending merged totals instead");
  }

  if (
    isDuplicateSubmission(
      cityId,
      worldId,
      troops,
      supportTroops,
      supportDetails,
    )
  ) {
    registerSpamClick();
    markCityFresh(cityId, worldId, troops);
    return;
  }

  return sendReports([
    {
      cityId: cityId || 0,
      worldId,
      ...(cityName ? { cityName } : {}),
      ...(typeof playerId === "number" ? { playerId } : {}),
      ...(playerName ? { playerName } : {}),
      ...(typeof allianceId === "number" ? { allianceId } : {}),
      troops,
      ...(supportTroops ? { supportTroops } : {}),
      ...(supportDetails && supportDetails.length ? { supportDetails } : {}),
      observedAt: new Date(),
    },
  ])
    .then((success) => {
      if (success) {
        resetSpamMeter();
        flashIndexButtonSuccess();
        markCityFresh(cityId, worldId, troops);
        rememberSubmission(
          cityId,
          worldId,
          troops,
          supportTroops,
          supportDetails,
        );
      }
    })
    .catch((err) => logger.error("sendReports failed", err));
}

// The button stays fully clickable — no disabled/dimmed state — but a
// click while a request is already in flight doesn't fire a second one;
// it's just tallied instead (clicksWhileInFlight, currently only feeding
// the SPAM_CLICK_THRESHOLD log below — this is the hook point for the
// planned gamification hit on repeated clicks, not built yet). Once the
// in-flight request resolves, the next click is free to fire a real one
// again — indexCurrentCity's own client-side dedup check (fast, in-memory)
// is what keeps that from actually hitting the network on unchanged data,
// not this guard.
const SPAM_CLICK_THRESHOLD = 4;

function withSpamGuard(fn, threshold = SPAM_CLICK_THRESHOLD) {
  let inFlight = false;
  let clicksWhileInFlight = 0;

  return (...args) => {
    if (inFlight) {
      clicksWhileInFlight += 1;
      if (clicksWhileInFlight >= threshold) {
        logger.log("special thing");
      }
      return;
    }

    inFlight = true;
    clicksWhileInFlight = 0;

    Promise.resolve(fn(...args)).finally(() => {
      inFlight = false;
    });
  };
}

watchDefenseHeader(withSpamGuard(indexCurrentCity));

injectSettingsButton();

// Standalone feature, not gated behind FEATURE_FLAGS.checkCityStaleness —
// showing the current city's already-indexed troops doesn't depend on the
// staleness-checking machinery below.
function openCityReportWindow() {
  const cityId = window.Game && window.Game.townId;
  const worldId = readWorldId();
  if (!cityId || !worldId) {
    logger.warn("openCityReportWindow: could not determine cityId/worldId, skipping");
    return;
  }

  fetchCityState(cityId, worldId)
    .then((data) => showCityReportWindow(data))
    .catch((err) => logger.error("openCityReportWindow failed", err));
}

injectCityReportButton(openCityReportWindow);

// Reflects whatever the current auth state already is at load (e.g. a
// previous session's token expired/was cleared) — doesn't wait for a
// request to 401 first.
refreshAuthWarningIndicator();

// Keeps an already-open report window showing the city currently being
// viewed, not whichever one was open when it was first launched. Skips the
// network request altogether when the window isn't open.
function refreshCityReportWindow() {
  if (!isCityReportWindowOpen()) return;

  const cityId = window.Game && window.Game.townId;
  const worldId = readWorldId();
  if (!cityId || !worldId) return;

  fetchCityState(cityId, worldId)
    .then((data) => refreshCityReportWindowIfOpen(data))
    .catch((err) => logger.error("refreshCityReportWindow failed", err));
}

// Best-effort check for any scheduled advance notice of an upcoming material
// privacy policy change. Sends no auth token and no game data.
fetch(`${API_BASE}/api/policy/status`)
  .then((res) => (res.ok ? res.json() : null))
  .then((data) => {
    if (data?.upcomingNotice) {
      setUpcomingPolicyNotice(data.upcomingNotice);
    }
  })
  .catch(() => {
    // non-fatal: policy notice check shouldn't block or log noise offline
  });

watchTownName(refreshCityReportWindow);

// The icon itself always renders — only the live staleness check (and the
// login prompt it can trigger) is gated by checkCityStaleness.
injectTownIndicator();

// Unattended, no click required — this is what surfaces the login modal at
// startup (via fetchLastReportTime -> authenticatedFetch) when the flag is
// on, rather than waiting for the user's first index click to hit a 401.
// Also re-runs on every city switch, keeping the indicator's dot current.
function refreshTownIndicator() {
  const cityId = window.Game && window.Game.townId;
  const worldId = readWorldId();
  if (!cityId || !worldId) {
    logger.warn(
      "checkCityStaleness: could not determine cityId/worldId, skipping",
    );
    return;
  }

  fetchLastReportTime(cityId, worldId)
    .then((lastReportedAt) => {
      const isStale = setTownIndicatorState(lastReportedAt);
      registerCityStaleness(cityId, worldId, isStale);
    })
    .catch((err) => logger.error("checkCityStaleness failed", err));
}

// Only reads already-known staleness (cityStaleness), doesn't check
// anything new — a city not yet visited/checked this session just gets no
// dot, same as its town indicator would show nothing until checked.
function isCityKnownStale(cityId) {
  const worldId = readWorldId();
  if (!worldId) return false;
  return cityStaleness.get(lastReportCacheKey(cityId, worldId)) === true;
}

// Flagging towns as needing attention is what Grepolis sells the
// Administrator (internally "curator") advisor for, so the whole staleness UI
// only exists while that advisor is actually active on this account: the
// "N stale cities" tally in the toolbar, the dots stamped into the town group
// list, and the red dot on the current city's name (plus its "Index needed!"
// tooltip) and on the Defense-tab index button. Hiring or letting the advisor
// lapse mid-session flips all of it both ways — nothing waits for a reload.
//
// What's left ungated is the indexing itself and the plain "Last indexed:
// <time>" tooltip, which describes only the city already on screen.
let townGroupsObserver = null;

function setStalenessUiEnabled(enabled) {
  if (enabled === stalenessUiEnabled) return;
  stalenessUiEnabled = enabled;

  // Owns every per-city dot (town name tile, index button) and clears the
  // town group list's dots when switched off.
  setStaleIndicatorsEnabled(enabled);

  if (enabled) {
    injectStaleIndicator();
    setStaleIndicatorState(cityStaleness.size, staleCityCount);
    townGroupsObserver = watchTownGroupsList(isCityKnownStale);
    return;
  }

  if (townGroupsObserver) {
    townGroupsObserver.disconnect();
    townGroupsObserver = null;
  }
  removeStaleIndicator();
}

if (FEATURE_FLAGS.checkCityStaleness) {
  refreshTownIndicator();

  const advisorWatch = watchAdvisor(setStalenessUiEnabled, CURATOR);
  watchTownName(() => {
    refreshTownIndicator();
    advisorWatch.recheck();
  });
}

if (typeof window !== "undefined" && window.__GTME_PERF__) {
  if (window.__GTME_PERF__ === true) {
    window.__GTME_PERF__ = {
      observerCallbacks: 0,
      observerFlushes: 0,
      scrapeCount: 0,
      lastScrapeMs: 0,
      scrapeSamplesMs: [],
    };
  }
  window.__GTME_PERF__.bootMs =
    typeof performance !== "undefined" ? performance.now() - bootStartMs : 0;
}

logger.log("loaded");
