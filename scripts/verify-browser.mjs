#!/usr/bin/env node
/**
 * Layer 5 — Real Headless Chromium (CDP) Grepolis Harness & Static Pages Verifier
 *
 * 1. Spins up an ephemeral local Express + mongodb-memory-server backend.
 * 2. Tests BOTH plain and --obfuscate production builds of dist/grass-touchers.js
 *    against tests/browser/mock-grepolis.html served on https://us145.grepolis.com/game/index:
 *    - Unauthenticated toolbar `!` -> popup /login?session=... -> real form submit ->
 *      /login/success -> polling token -> consent prompt -> Allow -> Defense tab Index click ->
 *      POST /api/reports 204 -> tooltip & MongoDB persistence verified
 *    - City Report window renders native troops
 *    - Administrator (curator) advisor fail-closed gate: inactive hides all staleness UI,
 *      active renders toolbar tally + dots, lapse tears down all staleness DOM markers
 *    - 0 console errors, 0 uncaught exceptions, 0 unexpected HTTP >= 400 responses
 * 3. Loads /, /install, /login, /login/success, /privacy on Desktop (1440x900) and
 *    Mobile (390x844, 360x800), checking scrollWidth <= innerWidth, 0 console/HTTP errors,
 *    and Chrome password-manager autofill attributes on /login.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MongoMemoryServer } from "mongodb-memory-server";
import { connectDb, closeDb, getDb } from "../server/db.js";
import { registerUser } from "../server/auth.js";
import { createApp } from "../server/index.js";
import {
  launchChromium,
  attachGrepolisNetworkBridge,
  waitForCondition,
} from "./lib/cdp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOCK_HTML = fs.readFileSync(
  path.join(REPO_ROOT, "tests", "browser", "mock-grepolis.html"),
  "utf8",
);

function parseArgs(argv) {
  const opts = { screenshotsDir: null, chromePath: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--screenshots" && argv[i + 1]) {
      opts.screenshotsDir = path.resolve(argv[++i]);
    } else if (argv[i] === "--chrome" && argv[i + 1]) {
      opts.chromePath = argv[++i];
    }
  }
  return opts;
}

function buildBundle({ obfuscate = false } = {}) {
  const args = [path.join(REPO_ROOT, "build.cjs")];
  if (obfuscate) args.push("--obfuscate");
  execFileSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, DEPLOY_TARGET: "" },
    stdio: "pipe",
  });
}

function assert(cond, message) {
  if (!cond) throw new Error(`Assertion failed: ${message}`);
}

async function runGrepolisE2E({ browser, localOrigin, modeLabel, username, password, screenshotsDir }) {
  console.log(`[verify-browser] Running Grepolis E2E (${modeLabel} bundle)...`);

  const page = await browser.newPage({ width: 1440, height: 900 });
  const consoleErrors = [];
  const pageExceptions = [];
  const unexpectedHttp = [];

  const offConsole = browser.cdp.on("Runtime.consoleAPICalled", (p, sid) => {
    if (sid !== page.sessionId) return;
    if (p.type === "error") {
      const text = (p.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
      consoleErrors.push(text);
    }
  });
  const offException = browser.cdp.on("Runtime.exceptionThrown", (p, sid) => {
    if (sid !== page.sessionId) return;
    pageExceptions.push(
      p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "Uncaught exception",
    );
  });

  const offBridge = await attachGrepolisNetworkBridge({
    cdp: browser.cdp,
    sessionId: page.sessionId,
    localApiOrigin: localOrigin,
    mockHtml: MOCK_HTML,
    onHttpResponse: ({ url, status }) => {
      // Expected transient statuses:
      // - 404 while polling /api/auth/session/<id> before login form submits
      if (status === 404 && url.includes("/api/auth/session/")) return;
      if (status >= 400) {
        unexpectedHttp.push(`${status} ${url}`);
      }
    },
  });

  try {
    await page.navigate("https://us145.grepolis.com/game/index");
    await page.evaluate(`(() => {
      localStorage.clear();
      sessionStorage.clear();
    })()`);

    // Inject the real built dist/grass-touchers.js via the same <script> mechanism as the Tampermonkey shell
    await page.evaluate(`(() => new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://magiceye.grasstouchers.gg/grass-touchers.js";
      s.onload = () => resolve(true);
      s.onerror = () => reject(new Error("Failed to load grass-touchers.js"));
      document.head.appendChild(s);
    }))()`);

    // 1. Unauthenticated state: toolbar `!` warning & login modal appear
    const loginHref = await waitForCondition(
      () =>
        page.evaluate(`(() => {
          const warn = document.getElementById("gt-auth-warning-btn");
          const link = document.querySelector("#gt-login-overlay a");
          return warn && link ? link.href : null;
        })()`),
      { label: "unauth warning and login modal" },
    );
    assert(
      loginHref.startsWith("https://magiceye.grasstouchers.gg/login?session="),
      `Unexpected login link href: ${loginHref}`,
    );

    if (screenshotsDir && modeLabel === "plain") {
      await page.screenshot(path.join(screenshotsDir, "grepolis-login-modal.png"));
    }

    // 2. Complete real /login form in a second tab against the live local Express server
    const parsedLogin = new URL(loginHref);
    const localLoginUrl = `${localOrigin}${parsedLogin.pathname}${parsedLogin.search}`;
    const loginPage = await browser.newPage({ width: 1280, height: 800 });
    try {
      await loginPage.navigate(localLoginUrl);
      await loginPage.evaluate(
        `(() => {
          document.getElementById("username").value = ${JSON.stringify(username)};
          document.getElementById("password").value = ${JSON.stringify(password)};
          document.getElementById("login-form").dispatchEvent(new Event("submit", { cancelable: true }));
        })()`,
      );

      await waitForCondition(
        () => loginPage.evaluate(`location.pathname === "/login/success"`),
        { label: "login navigation to /login/success" },
      );
    } finally {
      await loginPage.close();
    }

    // 3. Polling picks up token -> login modal closes -> consent prompt appears
    await waitForCondition(
      () =>
        page.evaluate(`Boolean(
          !document.getElementById("gt-login-overlay") &&
          document.getElementById("gt-consent-overlay")
        )`),
      { label: "consent prompt after login handoff", timeoutMs: 12_000 },
    );

    if (screenshotsDir && modeLabel === "plain") {
      await page.screenshot(path.join(screenshotsDir, "grepolis-consent-modal.png"));
    }

    // Click Allow on consent prompt
    await page.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll("#gt-consent-overlay button"))
        .find((b) => b.textContent === "Allow");
      if (!btn) throw new Error("Allow button missing");
      btn.click();
    })()`);

    await waitForCondition(
      () =>
        page.evaluate(
          `!document.getElementById("gt-consent-overlay") && !document.getElementById("gt-auth-warning-btn")`,
        ),
      { label: "consent accepted and auth warning cleared" },
    );

    // 4. Open Agora Defense tab and click Index button -> POST /api/reports -> 204
    await page.evaluate(`window.__MOCK_GREPOLIS__.openDefenseTab(2)`);
    await waitForCondition(
      () => page.evaluate(`Boolean(document.getElementById("gt-index-troops-btn-defense"))`),
      { label: "Defense-tab Index button injection" },
    );

    await page.evaluate(`document.getElementById("gt-index-troops-btn-defense").click()`);

    await waitForCondition(
      async () => {
        const count = await getDb().collection("reports").countDocuments({ cityId: 101, worldId: "us145" });
        return count >= 1;
      },
      { label: "report persisted in MongoDB" },
    );

    const tooltipAfterIndex = await waitForCondition(
      () =>
        page.evaluate(`(() => {
          const wrap = document.getElementById("gt-town-indicator");
          return wrap && wrap.title.includes("Last indexed:") ? wrap.title : null;
        })()`),
      { label: "Last indexed tooltip update" },
    );
    assert(
      !tooltipAfterIndex.includes("Index needed!"),
      `Freshly indexed city should not show 'Index needed!': ${tooltipAfterIndex}`,
    );

    // 5. Verify refresh token was stored on login, expire access token locally,
    // and open City Report window to prove silent proactive refresh rotates
    // gt_refresh_token with 0 login modals and 0 HTTP >= 400 errors.
    const initialRefreshToken = await page.evaluate(`localStorage.getItem("gt_refresh_token")`);
    assert(
      typeof initialRefreshToken === "string" && initialRefreshToken.length >= 32,
      `Expected gt_refresh_token in localStorage after login (${modeLabel})`,
    );

    await page.evaluate(`(() => {
      const current = localStorage.getItem("gt_auth_token");
      const [hdr, payloadB64, sig] = current.split(".");
      const padded = payloadB64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (payloadB64.length % 4)) % 4);
      const payload = JSON.parse(atob(padded));
      payload.exp = Math.floor(Date.now() / 1000) - 60;
      const nextPayload = btoa(JSON.stringify(payload)).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
      localStorage.setItem("gt_auth_token", hdr + "." + nextPayload + "." + sig);
    })()`);

    await page.evaluate(`document.getElementById("gt-city-report-btn").click()`);
    await waitForCondition(
      () =>
        page.evaluate(`(() => {
          const dlg = document.querySelector(".ui-dialog-content");
          return dlg && dlg.textContent.includes("Troops from this city:") && dlg.querySelector('[data-unit_id="sword"]');
        })()`),
      { label: "city report dialog rendered native troops after silent refresh" },
    );

    const postRefreshState = await page.evaluate(`({
      refreshToken: localStorage.getItem("gt_refresh_token"),
      loginModalOpen: Boolean(document.getElementById("gt-login-overlay")),
    })`);
    assert(
      postRefreshState.refreshToken && postRefreshState.refreshToken !== initialRefreshToken,
      `Expected gt_refresh_token to rotate after silent refresh (${modeLabel})`,
    );
    assert(
      !postRefreshState.loginModalOpen,
      `Login modal should not appear during silent refresh (${modeLabel})`,
    );

    // 6. Curator advisor gate E2E: inactive (fail-closed) -> active -> lapsed teardown
    // Switch to unindexed city 102 with curator INACTIVE
    await page.evaluate(`window.__MOCK_GREPOLIS__.switchCity(102, "02. Sparta", { sword: 50 })`);
    await waitForCondition(
      () =>
        page.evaluate(`(() => {
          const wrap = document.getElementById("gt-town-indicator");
          return wrap && wrap.title === "Never indexed";
        })()`),
      { label: "unindexed city 102 tooltip with curator inactive" },
    );

    const whileInactive = await page.evaluate(`({
      staleIndicator: Boolean(document.getElementById("gt-stale-indicator")),
      townDotDisplay: document.getElementById("gt-town-indicator-dot")?.style.display,
      btnDotDisplay: document.getElementById("gt-index-troops-btn-defense-stale-dot")?.style.display,
      groupDots: document.querySelectorAll(".gt-stale-dot").length,
    })`);
    assert(!whileInactive.staleIndicator, "Toolbar stale indicator must not exist while curator inactive");
    assert(whileInactive.townDotDisplay === "none", "Town stale dot must stay hidden while curator inactive");
    assert(whileInactive.btnDotDisplay === "none", "Defense-tab stale dot must stay hidden while curator inactive");
    assert(whileInactive.groupDots === 0, "Town-group stale dots must be 0 while curator inactive");

    // Flip curator ACTIVE and trigger city switch recheck
    await page.evaluate(`(() => {
      window.__MOCK_GREPOLIS__.setCurator(true);
      window.__MOCK_GREPOLIS__.switchCity(102, "02. Sparta (Curator)", { sword: 50 });
    })()`);

    await waitForCondition(
      () =>
        page.evaluate(`Boolean(
          document.getElementById("gt-stale-indicator") &&
          document.getElementById("gt-town-indicator-dot")?.style.display === "block" &&
          document.getElementById("gt-index-troops-btn-defense-stale-dot")?.style.display === "block" &&
          document.querySelectorAll(".gt-stale-dot").length >= 1
        )`),
      { label: "staleness UI enabled when curator active" },
    );

    if (screenshotsDir && modeLabel === "plain") {
      await page.screenshot(path.join(screenshotsDir, "grepolis-curator-active.png"));
    }

    // Flip curator INACTIVE -> every staleness DOM element tears down cleanly
    await page.evaluate(`(() => {
      window.__MOCK_GREPOLIS__.setCurator(false);
      window.__MOCK_GREPOLIS__.switchCity(102, "02. Sparta (Lapsed)", { sword: 50 });
    })()`);

    await waitForCondition(
      () =>
        page.evaluate(`Boolean(
          !document.getElementById("gt-stale-indicator") &&
          document.getElementById("gt-town-indicator-dot")?.style.display === "none" &&
          document.getElementById("gt-index-troops-btn-defense-stale-dot")?.style.display === "none" &&
          document.querySelectorAll(".gt-stale-dot").length === 0
        )`),
      { label: "staleness UI clean teardown on curator lapse" },
    );

    assert(consoleErrors.length === 0, `Console errors (${modeLabel}): ${consoleErrors.join("; ")}`);
    assert(pageExceptions.length === 0, `Page exceptions (${modeLabel}): ${pageExceptions.join("; ")}`);
    assert(
      unexpectedHttp.length === 0,
      `Unexpected HTTP >= 400 (${modeLabel}): ${unexpectedHttp.join("; ")}`,
    );

    console.log(`[verify-browser] PASS Grepolis E2E (${modeLabel})`);
  } finally {
    offConsole();
    offException();
    offBridge();
    await page.close();
  }
}

async function verifyStaticPages({ browser, localOrigin, screenshotsDir }) {
  const routes = ["/", "/install", "/login", "/login/success", "/privacy"];
  const viewports = [
    { name: "desktop-1440x900", width: 1440, height: 900 },
    { name: "mobile-390x844", width: 390, height: 844 },
    { name: "mobile-360x800", width: 360, height: 800 },
  ];

  for (const vp of viewports) {
    const page = await browser.newPage({ width: vp.width, height: vp.height });
    const errors = [];
    const httpErrors = [];

    const offConsole = browser.cdp.on("Runtime.consoleAPICalled", (p, sid) => {
      if (sid === page.sessionId && p.type === "error") {
        errors.push((p.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
      }
    });
    const offEx = browser.cdp.on("Runtime.exceptionThrown", (p, sid) => {
      if (sid === page.sessionId) {
        errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "Exception");
      }
    });
    const offNet = browser.cdp.on("Network.responseReceived", (p, sid) => {
      if (sid === page.sessionId && p.response?.status >= 400) {
        httpErrors.push(`${p.response.status} ${p.response.url}`);
      }
    });

    try {
      for (const route of routes) {
        await page.navigate(`${localOrigin}${route}`);
        const metrics = await page.evaluate(`({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          title: document.title,
        })`);
        assert(
          metrics.scrollWidth <= metrics.innerWidth,
          `Horizontal overflow on ${route} (${vp.name}): scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
        );

        if (route === "/login") {
          const autofill = await page.evaluate(`({
            method: document.querySelector("#login-form")?.getAttribute("method"),
            userName: document.querySelector("#username")?.getAttribute("name"),
            userAuto: document.querySelector("#username")?.getAttribute("autocomplete"),
            passName: document.querySelector("#password")?.getAttribute("name"),
            passAuto: document.querySelector("#password")?.getAttribute("autocomplete"),
          })`);
          assert(autofill.method?.toLowerCase() === "post", "/login form must use method=post");
          assert(autofill.userName === "username", "/login username input missing name=username");
          assert(autofill.userAuto === "username", "/login username input missing autocomplete=username");
          assert(autofill.passName === "password", "/login password input missing name=password");
          assert(
            autofill.passAuto === "current-password",
            "/login password input missing autocomplete=current-password",
          );
        }

        if (screenshotsDir && (vp.name === "desktop-1440x900" || vp.name === "mobile-390x844")) {
          const safeRoute = route === "/" ? "home" : route.slice(1).replace(/\//g, "-");
          await page.screenshot(path.join(screenshotsDir, `static-${safeRoute}-${vp.name}.png`));
        }
      }

      assert(errors.length === 0, `Static page console/runtime errors (${vp.name}): ${errors.join("; ")}`);
      assert(httpErrors.length === 0, `Static page HTTP >= 400 (${vp.name}): ${httpErrors.join("; ")}`);
      console.log(`[verify-browser] PASS static pages (${vp.name}, ${routes.length} routes)`);
    } finally {
      offConsole();
      offEx();
      offNet();
      await page.close();
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let mongod;
  let server;
  let browser;

  try {
    mongod = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongod.getUri();
    process.env.MONGODB_DB = "gtme_browser_test";
    process.env.JWT_SECRET = "browser-test-jwt-secret-key-32bytes";
    await closeDb();
    await connectDb();

    const app = createApp();
    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = /** @type {import("node:net").AddressInfo} */ (server.address());
    const localOrigin = `http://127.0.0.1:${addr.port}`;

    browser = await launchChromium({ chromePath: opts.chromePath });

    // Plain bundle E2E
    buildBundle({ obfuscate: false });
    await registerUser("browser_plain", "Pass1234!");
    await runGrepolisE2E({
      browser,
      localOrigin,
      modeLabel: "plain",
      username: "browser_plain",
      password: "Pass1234!",
      screenshotsDir: opts.screenshotsDir,
    });

    // Clear reports between plain and obfuscated E2E runs
    await getDb().collection("reports").deleteMany({});
    await getDb().collection("cityState").deleteMany({});

    // Obfuscated bundle E2E
    buildBundle({ obfuscate: true });
    await registerUser("browser_obf", "Pass1234!");
    await runGrepolisE2E({
      browser,
      localOrigin,
      modeLabel: "obfuscated",
      username: "browser_obf",
      password: "Pass1234!",
      screenshotsDir: null,
    });

    // Static pages verification across desktop + mobile viewports
    await verifyStaticPages({
      browser,
      localOrigin,
      screenshotsDir: opts.screenshotsDir,
    });

    console.log("[verify-browser] ALL BROWSER CHECKS PASSED");
  } finally {
    // Restore clean plain prod bundle in dist/
    try {
      buildBundle({ obfuscate: false });
    } catch {
      // ignore
    }
    if (browser) await browser.close();
    if (server) await new Promise((r) => server.close(r));
    await closeDb();
    if (mongod) await mongod.stop();
  }
}

main().catch((err) => {
  console.error("[verify-browser] FAILED:", err);
  process.exit(1);
});
