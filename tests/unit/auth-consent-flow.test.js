// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { decodeJwtPayload } from "../../src/jwt.js";
import {
  getStoredToken,
  setStoredToken,
  clearStoredToken,
  generateSessionId,
  pollForToken,
} from "../../src/auth.js";
import {
  hasDeclinedConsentThisSession,
  setDeclinedConsentThisSession,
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
});
