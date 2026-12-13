// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { decodeJwtPayload } from "../../src/jwt.js";
import {
  getStoredToken,
  setStoredToken,
  clearStoredToken,
  getStoredRefreshToken,
  setStoredRefreshToken,
  clearStoredRefreshToken,
  setStoredAuth,
  clearStoredAuth,
  isTokenExpiringSoon,
  generateSessionId,
  pollForToken,
  pollForSession,
} from "../../src/auth.js";
import {
  hasDeclinedConsentThisSession,
  setDeclinedConsentThisSession,
  grantConsent,
} from "../../src/consentApi.js";
import { CURRENT_POLICY_VERSION } from "../../shared/policy.js";

function makeFakeJwt(payloadObj) {
  const b64url = (obj) =>
    btoa(JSON.stringify(obj))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payloadObj)}.sig`;
}

describe("src/jwt, src/auth, src/consentApi & src/index auth/consent flow", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = "";
  });

  it("decodeJwtPayload decodes URL-safe base64 (-, _) without Node Buffer and rejects malformed tokens", () => {
    // Include characters whose base64 encoding exercises '-' and '_' (e.g. ">>>???")
    const token = makeFakeJwt({
      username: "alice",
      note: ">>>???___---",
      consentedAt: "2026-12-12T00:00:00.000Z",
      consentedPolicyVersion: CURRENT_POLICY_VERSION,
    });
    const decoded = decodeJwtPayload(token);
    expect(decoded.username).toBe("alice");
    expect(decoded.note).toBe(">>>???___---");
    expect(decodeJwtPayload("not.a.valid-json-token")).toBeNull();
    expect(decodeJwtPayload(null)).toBeNull();
  });

  it("stores/clears tokens, generates session ids, and polls until token ready", async () => {
    expect(getStoredToken()).toBeNull();
    setStoredToken("abc.def.ghi");
    expect(getStoredToken()).toBe("abc.def.ghi");
    clearStoredToken();
    expect(getStoredToken()).toBeNull();

    const s1 = generateSessionId();
    const s2 = generateSessionId();
    expect(s1).toBeTruthy();
    expect(s1).not.toBe(s2);

    let attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      attempts += 1;
      if (attempts < 2) {
        return new Response(JSON.stringify({ error: "not ready" }), { status: 404 });
      }
      return new Response(JSON.stringify({ token: "polled-jwt" }), { status: 200 });
    });

    const token = await pollForToken("https://example.test", "sess-1", {
      intervalMs: 1,
      timeoutMs: 1000,
    });
    expect(token).toBe("polled-jwt");
    expect(attempts).toBe(2);
  });

  it("deduplicates concurrent 401s into one single-flight login session", async () => {
    vi.resetModules();
    const validToken = makeFakeJwt({
      _id: "u1",
      username: "alice",
      iat: 2,
      consentedAt: "2026-12-12T00:00:00.000Z",
      consentedPolicyVersion: CURRENT_POLICY_VERSION,
    });
    // Start with a distinct valid-shaped token that returns 401 from the API
    setStoredToken(
      makeFakeJwt({
        _id: "u1",
        username: "alice",
        iat: 1,
        consentedAt: "2026-12-12T00:00:00.000Z",
        consentedPolicyVersion: CURRENT_POLICY_VERSION,
      }),
    );

    // Disable startup staleness auto-fetch so we control concurrent calls cleanly
    localStorage.setItem(
      "gt_feature_flags",
      JSON.stringify({ checkCityStaleness: false, message: false, showTownIcon: true }),
    );

    const sessionIdsSeen = new Set();
    let reportCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/api/policy/status")) {
        return new Response(JSON.stringify({ currentVersion: CURRENT_POLICY_VERSION, upcomingNotice: null }), {
          status: 200,
        });
      }
      if (u.includes("/api/auth/session/")) {
        const sid = u.split("/api/auth/session/")[1];
        sessionIdsSeen.add(sid);
        // Resolve after a short async tick so both callers share the in-flight login promise
        await new Promise((r) => setTimeout(r, 15));
        return new Response(JSON.stringify({ token: validToken }), { status: 200 });
      }
      if (u.includes("/api/reports")) {
        reportCalls += 1;
        const authHeader = /** @type {Record<string, string>} */ (init?.headers)?.Authorization;
        if (authHeader === `Bearer ${validToken}`) {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ error: "expired" }), { status: 401 });
      }
      return new Response("{}", { status: 200 });
    });

    const { authenticatedFetch } = await import("../../src/index.js");

    const [r1, r2] = await Promise.all([
      authenticatedFetch((tok) =>
        fetch("https://magiceye.grasstouchers.gg/api/reports", {
          headers: { Authorization: `Bearer ${tok}` },
        }),
      ),
      authenticatedFetch((tok) =>
        fetch("https://magiceye.grasstouchers.gg/api/reports", {
          headers: { Authorization: `Bearer ${tok}` },
        }),
      ),
    ]);

    expect(r1?.status).toBe(204);
    expect(r2?.status).toBe(204);
    expect(sessionIdsSeen.size).toBe(1);
    expect(reportCalls).toBe(4); // 2 initial 401s + 2 retries with single fresh token
  });

  it("deduplicates concurrent 428s into one consent prompt, and declining suppresses outbound reports", async () => {
    vi.resetModules();
    const staleToken = makeFakeJwt({
      _id: "u1",
      username: "alice",
      consentedAt: "2026-12-12T00:00:00.000Z",
      consentedPolicyVersion: CURRENT_POLICY_VERSION,
    });
    const refreshedToken = makeFakeJwt({
      _id: "u1",
      username: "alice",
      consentedAt: "2026-12-12T01:00:00.000Z",
      consentedPolicyVersion: CURRENT_POLICY_VERSION,
    });
    setStoredToken(staleToken);
    localStorage.setItem(
      "gt_feature_flags",
      JSON.stringify({ checkCityStaleness: false, message: false, showTownIcon: true }),
    );

    let consentPostCalls = 0;
    let outboundReportCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/api/policy/status")) {
        return new Response(JSON.stringify({ currentVersion: CURRENT_POLICY_VERSION, upcomingNotice: null }), {
          status: 200,
        });
      }
      if (u.endsWith("/api/consent") && init?.method === "POST") {
        consentPostCalls += 1;
        return new Response(JSON.stringify({ token: refreshedToken }), { status: 200 });
      }
      if (u.includes("/api/reports")) {
        outboundReportCalls += 1;
        const authHeader = /** @type {Record<string, string>} */ (init?.headers)?.Authorization;
        if (authHeader === `Bearer ${refreshedToken}`) {
          return new Response(null, { status: 204 });
        }
        return new Response(
          JSON.stringify({ reason: "policy_updated", policyVersion: CURRENT_POLICY_VERSION }),
          { status: 428 },
        );
      }
      return new Response("{}", { status: 200 });
    });

    const { authenticatedFetch, sendReports } = await import("../../src/index.js");

    // Fire two concurrent requests that both hit 428
    const p1 = authenticatedFetch((tok) =>
      fetch("https://magiceye.grasstouchers.gg/api/reports", {
        headers: { Authorization: `Bearer ${tok}` },
      }),
    );
    const p2 = authenticatedFetch((tok) =>
      fetch("https://magiceye.grasstouchers.gg/api/reports", {
        headers: { Authorization: `Bearer ${tok}` },
      }),
    );

    // Wait for single consent modal to mount
    await new Promise((r) => setTimeout(r, 15));
    const overlays = document.querySelectorAll("#gt-consent-overlay");
    expect(overlays).toHaveLength(1);

    // Click "Allow"
    const allowBtn = Array.from(overlays[0].querySelectorAll("button")).find(
      (b) => b.textContent === "Allow",
    );
    allowBtn.click();

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1?.status).toBe(204);
    expect(res2?.status).toBe(204);
    expect(consentPostCalls).toBe(1);

    // Now test declining consent suppresses all outbound /api/reports calls for the session
    setDeclinedConsentThisSession(true);
    expect(hasDeclinedConsentThisSession()).toBe(true);
    const beforeCalls = outboundReportCalls;

    const sent = await sendReports([
      {
        cityId: 101,
        worldId: "us145",
        troops: { sword: 10 },
        observedAt: new Date(),
      },
    ]);
    expect(sent).toBe(false);
    expect(outboundReportCalls).toBe(beforeCalls);
  });

  it("manages refresh token storage, detects expiring JWTs, and polls session pairs", async () => {
    expect(getStoredRefreshToken()).toBeNull();
    setStoredRefreshToken("rt-1");
    expect(getStoredRefreshToken()).toBe("rt-1");
    clearStoredRefreshToken();
    expect(getStoredRefreshToken()).toBeNull();

    setStoredAuth({ token: "jwt-1", refreshToken: "rt-2" });
    expect(getStoredToken()).toBe("jwt-1");
    expect(getStoredRefreshToken()).toBe("rt-2");
    clearStoredAuth();
    expect(getStoredToken()).toBeNull();
    expect(getStoredRefreshToken()).toBeNull();

    const nowSec = Math.floor(Date.now() / 1000);
    expect(isTokenExpiringSoon(makeFakeJwt({ exp: nowSec - 10 }))).toBe(true);
    expect(isTokenExpiringSoon(makeFakeJwt({ exp: nowSec + 30 }))).toBe(true);
    expect(isTokenExpiringSoon(makeFakeJwt({ exp: nowSec + 300 }))).toBe(false);
    expect(isTokenExpiringSoon(makeFakeJwt({ username: "no-exp" }))).toBe(false);
    expect(isTokenExpiringSoon("not-a-jwt")).toBe(true);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ token: "jwt-polled", refreshToken: "rt-polled" }), {
        status: 200,
      }),
    );
    const session = await pollForSession("https://example.test", "sess-2", {
      intervalMs: 1,
      timeoutMs: 500,
    });
    expect(session).toEqual({ token: "jwt-polled", refreshToken: "rt-polled" });
  });

  it("proactively refreshes expiring access tokens with single-flight deduplication and zero 401s", async () => {
    vi.resetModules();
    const nowSec = Math.floor(Date.now() / 1000);
    const expiringJwt = makeFakeJwt({
      _id: "u1",
      username: "alice",
      exp: nowSec + 15,
      consentedAt: "2026-12-12T00:00:00.000Z",
      consentedPolicyVersion: CURRENT_POLICY_VERSION,
    });
    const freshJwt = makeFakeJwt({
      _id: "u1",
      username: "alice",
      exp: nowSec + 3600,
      consentedAt: "2026-12-12T00:00:00.000Z",
      consentedPolicyVersion: CURRENT_POLICY_VERSION,
    });

    setStoredAuth({ token: expiringJwt, refreshToken: "rt-old" });
    localStorage.setItem(
      "gt_feature_flags",
      JSON.stringify({ checkCityStaleness: false, message: false, showTownIcon: true }),
    );

    let refreshCalls = 0;
    let report401s = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/api/policy/status")) {
        return new Response(
          JSON.stringify({ currentVersion: CURRENT_POLICY_VERSION, upcomingNotice: null }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/auth/refresh")) {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(JSON.stringify({ token: freshJwt, refreshToken: "rt-new" }), {
          status: 200,
        });
      }
      if (u.includes("/api/reports")) {
        const authHeader = /** @type {Record<string, string>} */ (init?.headers)?.Authorization;
        if (authHeader === `Bearer ${freshJwt}`) {
          return new Response(null, { status: 204 });
        }
        report401s += 1;
        return new Response(JSON.stringify({ error: "expired" }), { status: 401 });
      }
      return new Response("{}", { status: 200 });
    });

    const { authenticatedFetch } = await import("../../src/index.js");
    const [r1, r2] = await Promise.all([
      authenticatedFetch((tok) =>
        fetch("https://magiceye.grasstouchers.gg/api/reports", {
          headers: { Authorization: `Bearer ${tok}` },
        }),
      ),
      authenticatedFetch((tok) =>
        fetch("https://magiceye.grasstouchers.gg/api/reports", {
          headers: { Authorization: `Bearer ${tok}` },
        }),
      ),
    ]);

    expect(r1?.status).toBe(204);
    expect(r2?.status).toBe(204);
    expect(refreshCalls).toBe(1);
    expect(report401s).toBe(0);
    expect(getStoredToken()).toBe(freshJwt);
    expect(getStoredRefreshToken()).toBe("rt-new");
    expect(document.getElementById("gt-login-overlay")).toBeNull();
  });

  it("handles 409 multi-tab rotation race, 401 fallback to login, 403 ban without popup loop, and 5xx token preservation", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const expiredJwt = makeFakeJwt({
      _id: "u1",
      username: "alice",
      exp: nowSec - 30,
      consentedAt: "2026-12-12T00:00:00.000Z",
      consentedPolicyVersion: CURRENT_POLICY_VERSION,
    });
    const siblingFreshJwt = makeFakeJwt({
      _id: "u1",
      username: "alice",
      exp: nowSec + 3600,
      consentedAt: "2026-12-12T00:00:00.000Z",
      consentedPolicyVersion: CURRENT_POLICY_VERSION,
    });

    localStorage.setItem(
      "gt_feature_flags",
      JSON.stringify({ checkCityStaleness: false, message: false, showTownIcon: true }),
    );

    // Case A: 409 multi-tab grace window -> sibling tab wrote fresh token to localStorage
    vi.resetModules();
    setStoredAuth({ token: expiredJwt, refreshToken: "rt-raced" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/api/policy/status")) {
        return new Response(
          JSON.stringify({ currentVersion: CURRENT_POLICY_VERSION, upcomingNotice: null }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/auth/refresh")) {
        setStoredAuth({ token: siblingFreshJwt, refreshToken: "rt-sibling" });
        return new Response(JSON.stringify({ error: "token recently rotated" }), { status: 409 });
      }
      if (u.includes("/api/reports")) {
        const authHeader = /** @type {Record<string, string>} */ (init?.headers)?.Authorization;
        return new Response(null, { status: authHeader === `Bearer ${siblingFreshJwt}` ? 204 : 401 });
      }
      return new Response("{}", { status: 200 });
    });

    let mod = await import("../../src/index.js");
    const r409 = await mod.authenticatedFetch((tok) =>
      fetch("https://magiceye.grasstouchers.gg/api/reports", {
        headers: { Authorization: `Bearer ${tok}` },
      }),
    );
    expect(r409?.status).toBe(204);
    expect(getStoredRefreshToken()).toBe("rt-sibling");

    // Case B: 500 transient error preserves refresh token and opens no login popup
    vi.resetModules();
    setStoredAuth({ token: expiredJwt, refreshToken: "rt-keep" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/policy/status")) {
        return new Response(
          JSON.stringify({ currentVersion: CURRENT_POLICY_VERSION, upcomingNotice: null }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/auth/refresh")) {
        return new Response(JSON.stringify({ error: "db hiccup" }), { status: 500 });
      }
      return new Response("{}", { status: 200 });
    });

    mod = await import("../../src/index.js");
    const r500 = await mod.authenticatedFetch((tok) =>
      fetch("https://magiceye.grasstouchers.gg/api/reports", {
        headers: { Authorization: `Bearer ${tok}` },
      }),
    );
    expect(r500).toBeNull();
    expect(getStoredRefreshToken()).toBe("rt-keep");
    expect(document.getElementById("gt-login-overlay")).toBeNull();

    // Case C: 403 banned clears tokens and does NOT open login popup
    vi.resetModules();
    setStoredAuth({ token: expiredJwt, refreshToken: "rt-banned" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/policy/status")) {
        return new Response(
          JSON.stringify({ currentVersion: CURRENT_POLICY_VERSION, upcomingNotice: null }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/auth/refresh")) {
        return new Response(JSON.stringify({ error: "account banned" }), { status: 403 });
      }
      return new Response("{}", { status: 200 });
    });

    mod = await import("../../src/index.js");
    const r403 = await mod.authenticatedFetch((tok) =>
      fetch("https://magiceye.grasstouchers.gg/api/reports", {
        headers: { Authorization: `Bearer ${tok}` },
      }),
    );
    expect(r403).toBeNull();
    expect(getStoredToken()).toBeNull();
    expect(getStoredRefreshToken()).toBeNull();
    expect(document.getElementById("gt-login-overlay")).toBeNull();

    // Subsequent city-switch / authenticatedFetch call stays suppressed (no login popup loop)
    const r403Followup = await mod.authenticatedFetch((tok) =>
      fetch("https://magiceye.grasstouchers.gg/api/reports", {
        headers: { Authorization: `Bearer ${tok}` },
      }),
    );
    expect(r403Followup).toBeNull();
    expect(document.getElementById("gt-login-overlay")).toBeNull();

    // Case D: 401 refresh failure clears tokens and falls back to login popup
    vi.resetModules();
    setStoredAuth({ token: expiredJwt, refreshToken: "rt-expired" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/api/policy/status")) {
        return new Response(
          JSON.stringify({ currentVersion: CURRENT_POLICY_VERSION, upcomingNotice: null }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/auth/refresh")) {
        return new Response(JSON.stringify({ error: "invalid or expired refresh token" }), {
          status: 401,
        });
      }
      if (u.includes("/api/auth/session/")) {
        return new Response(
          JSON.stringify({ token: siblingFreshJwt, refreshToken: "rt-fresh-login" }),
          { status: 200 },
        );
      }
      if (u.includes("/api/reports")) {
        const authHeader = /** @type {Record<string, string>} */ (init?.headers)?.Authorization;
        return new Response(null, { status: authHeader === `Bearer ${siblingFreshJwt}` ? 204 : 401 });
      }
      return new Response("{}", { status: 200 });
    });

    mod = await import("../../src/index.js");
    const r401 = await mod.authenticatedFetch((tok) =>
      fetch("https://magiceye.grasstouchers.gg/api/reports", {
        headers: { Authorization: `Bearer ${tok}` },
      }),
    );
    expect(r401?.status).toBe(204);
    expect(getStoredRefreshToken()).toBe("rt-fresh-login");
  });

  it("silently refreshes an expired access token when toggling consent in Settings", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const expiredJwt = makeFakeJwt({
      _id: "u1",
      username: "alice",
      exp: nowSec - 60,
      consentedAt: null,
      consentedPolicyVersion: null,
    });
    const refreshedJwt = makeFakeJwt({
      _id: "u1",
      username: "alice",
      exp: nowSec + 3600,
      consentedAt: null,
      consentedPolicyVersion: null,
    });
    const consentedJwt = makeFakeJwt({
      _id: "u1",
      username: "alice",
      exp: nowSec + 3600,
      consentedAt: "2026-12-12T00:00:00.000Z",
      consentedPolicyVersion: CURRENT_POLICY_VERSION,
    });

    setStoredAuth({ token: expiredJwt, refreshToken: "rt-settings" });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/api/auth/refresh")) {
        return new Response(
          JSON.stringify({ token: refreshedJwt, refreshToken: "rt-settings-2" }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/consent") && init?.method === "POST") {
        const authHeader = /** @type {Record<string, string>} */ (init?.headers)?.Authorization;
        if (authHeader === `Bearer ${refreshedJwt}`) {
          return new Response(JSON.stringify({ token: consentedJwt }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "expired" }), { status: 401 });
      }
      return new Response("{}", { status: 404 });
    });

    const next = await grantConsent(expiredJwt);
    expect(next).toBe(consentedJwt);
    expect(getStoredToken()).toBe(consentedJwt);
    expect(getStoredRefreshToken()).toBe("rt-settings-2");

    // When proactive refresh fails with 500 on an already-expired token,
    // grantConsent aborts cleanly without sending a doomed /api/consent call
    // or triggering a duplicate refresh.
    let failRefreshCalls = 0;
    let doomedConsentCalls = 0;
    setStoredAuth({ token: expiredJwt, refreshToken: "rt-transient" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/auth/refresh")) {
        failRefreshCalls += 1;
        return new Response(JSON.stringify({ error: "db hiccup" }), { status: 500 });
      }
      if (u.endsWith("/api/consent")) {
        doomedConsentCalls += 1;
        return new Response(JSON.stringify({ error: "expired" }), { status: 401 });
      }
      return new Response("{}", { status: 404 });
    });

    const failedToggle = await grantConsent(expiredJwt);
    expect(failedToggle).toBeNull();
    expect(failRefreshCalls).toBe(1);
    expect(doomedConsentCalls).toBe(0);
    expect(getStoredRefreshToken()).toBe("rt-transient");
  });
});
