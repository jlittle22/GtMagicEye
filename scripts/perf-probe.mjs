#!/usr/bin/env node
/**
 * GT Magic Eye — Userscript + Express/MongoDB Performance Probe (`perf-health`)
 *
 * Self-contained Node 22+ CDP + MongoDB performance & memory regression harness.
 * Evaluates all 18 budgets in `docs/perf/PERFORMANCE_BUDGETS.md`, compares against
 * `docs/perf/baseline.json`, prints a scored 0-100 PASS/WARN/FAIL table (or JSON),
 * and exits non-zero under `--strict` on critical failures.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { connectDb, closeDb, getDb } from "../server/db.js";
import { registerUser, loginUser, hashRefreshToken } from "../server/auth.js";
import { createTeamWithLeader, createTeamInvite, hashInviteCode } from "../server/teams.js";
import { createApp } from "../server/index.js";
import {
  storeSessionToken,
  getSessionCount,
  clearAllSessions,
  MAX_SESSIONS,
} from "../server/loginSessions.js";
import { CURRENT_POLICY_VERSION } from "../shared/policy.js";
import {
  launchChromium,
  attachGrepolisNetworkBridge,
  waitForCondition,
} from "./lib/cdp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const BASELINE_PATH = path.join(REPO_ROOT, "docs", "perf", "baseline.json");
const MOCK_HTML = fs.readFileSync(
  path.join(REPO_ROOT, "tests", "browser", "mock-grepolis.html"),
  "utf8",
);

function parseArgs(argv) {
  const opts = {
    chromePath: null,
    json: false,
    strict: false,
    strictWarn: false,
    writeBaseline: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--chrome" && argv[i + 1]) opts.chromePath = argv[++i];
    else if (arg === "--json") opts.json = true;
    else if (arg === "--strict") opts.strict = true;
    else if (arg === "--strict-warn") opts.strictWarn = true;
    else if (arg === "--write-baseline") opts.writeBaseline = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--local") continue; // accepted for symmetry with check-perf.sh
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function collectStages(planNode, out = []) {
  if (!planNode || typeof planNode !== "object") return out;
  if (typeof planNode.stage === "string") out.push(planNode.stage);
  if (planNode.inputStage) collectStages(planNode.inputStage, out);
  if (Array.isArray(planNode.inputStages)) {
    for (const child of planNode.inputStages) collectStages(child, out);
  }
  return out;
}

function buildBundle({ obfuscate = false } = {}) {
  const args = [path.join(REPO_ROOT, "build.cjs")];
  if (obfuscate) args.push("--obfuscate");
  execFileSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, DEPLOY_TARGET: "" },
    stdio: "pipe",
  });
  return fs.statSync(path.join(REPO_ROOT, "dist", "grass-touchers.js")).size;
}

async function measureColdStartMs(mongoUri) {
  // Spawn a real server/index.js process on an ephemeral port and time until /api/policy/status returns 200
  const port = 18000 + Math.floor(Math.random() * 10000);
  const start = performance.now();
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "server", "index.js")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      MONGODB_URI: mongoUri,
      MONGODB_DB: "gtme_perf_coldstart",
      JWT_SECRET: "perf-probe-coldstart-secret-32bytes",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitForCondition(
      async () => {
        if (child.exitCode !== null) {
          throw new Error(`server/index.js exited early with code ${child.exitCode}`);
        }
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/policy/status`);
          return res.status === 200;
        } catch {
          return false;
        }
      },
      { timeoutMs: 8_000, intervalMs: 25, label: "Express cold start" },
    );
    return performance.now() - start;
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      child.once("exit", resolve);
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
    });
  }
}

async function measureApiAndDb({ localOrigin, token, refreshToken, userId, userObjectId }) {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };

  // Warmup 1 request so bcrypt/JWT/connection pool isn't cold
  await fetch(`${localOrigin}/api/reports`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      scriptVersion: "0.1.0",
      reports: [
        {
          cityId: 9000,
          worldId: "us145",
          playerId: 500,
          playerName: "PerfPlayer",
          allianceId: 77,
          troops: { sword: 10 },
          observedAt: new Date().toISOString(),
        },
      ],
    }),
  });

  // 1. POST /api/reports (1 city) P95 across 20 requests (varying count so real writes happen)
  const singleLatencies = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const res = await fetch(`${localOrigin}/api/reports`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        scriptVersion: "0.1.0",
        reports: [
          {
            cityId: 1000 + i,
            cityName: `Perf City ${i}`,
            worldId: "us145",
            playerId: 500,
            playerName: "PerfPlayer",
            allianceId: 77,
            troops: { sword: 100 + i, archer: 50 },
            observedAt: new Date().toISOString(),
          },
        ],
      }),
    });
    const dt = performance.now() - t0;
    if (res.status !== 204) throw new Error(`1-city POST /api/reports returned ${res.status}`);
    singleLatencies.push(dt);
  }

  // 2. POST /api/reports (50-city batch) P95 across 10 batches
  const batchLatencies = [];
  for (let run = 0; run < 10; run++) {
    const reports = Array.from({ length: 50 }, (_, c) => ({
      cityId: 2000 + c,
      cityName: `Batch City ${c}`,
      worldId: "us145",
      playerId: 500,
      playerName: "PerfPlayer",
      allianceId: 77,
      troops: { sword: 50 + run, bireme: 10 + c },
      observedAt: new Date().toISOString(),
    }));
    const t0 = performance.now();
    const res = await fetch(`${localOrigin}/api/reports`, {
      method: "POST",
      headers,
      body: JSON.stringify({ scriptVersion: "0.1.0", reports }),
    });
    const dt = performance.now() - t0;
    if (res.status !== 204) throw new Error(`50-city POST /api/reports returned ${res.status}`);
    batchLatencies.push(dt);
  }

  // 3. GET /api/reports/last P95 across 25 requests
  const lastLatencies = [];
  for (let i = 0; i < 25; i++) {
    const cityId = 2000 + (i % 50);
    const t0 = performance.now();
    const res = await fetch(
      `${localOrigin}/api/reports/last?cityId=${cityId}&worldId=us145`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const dt = performance.now() - t0;
    if (res.status !== 200) throw new Error(`GET /api/reports/last returned ${res.status}`);
    await res.json();
    lastLatencies.push(dt);
  }

  // 4. POST /api/reports/cityStates (500-city batch, team_leader scope) P95 across 15 requests
  const db = getDb();
  const createdTeam = await createTeamWithLeader(db, {
    worldId: "us145",
    allianceId: 77,
    name: "Perf Team",
    leaderUsername: "perf_user",
  });
  const teamObjectId = new ObjectId(createdTeam.team.teamId);
  const createdInvite = await createTeamInvite(db, createdTeam.team.teamId, userId, {
    label: "Perf Invite",
  });

  const now = new Date();
  const seededCityIds = Array.from({ length: 500 }, (_, i) => 50_000 + i);
  await db.collection("cityState").insertMany(
    seededCityIds.map((cityId, idx) => ({
      worldId: "us145",
      cityId,
      allianceId: 77,
      troops: { sword: 200 + (idx % 50), bireme: 100 },
      supportTroops: { bireme: 50 },
      lastObservedAt: now,
      lastReportedAt: now,
      lastReportedBy: {
        _id: idx % 2 === 0 ? userId : new ObjectId().toString(),
        username: idx % 2 === 0 ? "perf_user" : "perf_teammate",
        approvedAt: null,
        createdAt: now,
        consentedAt: now,
        consentedPolicyVersion: CURRENT_POLICY_VERSION,
      },
      teamId: teamObjectId,
    })),
  );

  const cityStates500Latencies = [];
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now();
    const res = await fetch(`${localOrigin}/api/reports/cityStates`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldId: "us145", cityIds: seededCityIds }),
    });
    const dt = performance.now() - t0;
    if (res.status !== 200) {
      throw new Error(`500-city POST /api/reports/cityStates returned ${res.status}`);
    }
    const body = await res.json();
    if (Object.keys(body.cities || {}).length !== 500) {
      throw new Error(`Expected 500 cities in batch response, got ${Object.keys(body.cities || {}).length}`);
    }
    cityStates500Latencies.push(dt);
  }

  // 5. DB explain("executionStats") COLLSCAN & selectivity across hot queries
  await db.collection("suppressedPlayers").updateOne(
    { worldId: "us145", playerId: 999 },
    { $set: { worldId: "us145", playerId: 999, suppressedAt: new Date() } },
    { upsert: true },
  );

  const cutoff = new Date(Date.now() - 60_000);
  const queries = [
    db.collection("reports").find({
      $or: [
        { "submittedBy._id": userId, cityId: 2000, worldId: "us145", insertedAt: { $gte: cutoff } },
        { "submittedBy._id": userId, cityId: 2001, worldId: "us145", insertedAt: { $gte: cutoff } },
      ],
    }),
    db
      .collection("reports")
      .find({ cityId: 2000, worldId: "us145", "submittedBy._id": userId })
      .sort({ insertedAt: -1 })
      .limit(1),
    db.collection("cityState").find({ worldId: "us145", allianceId: 77 }),
    db.collection("cityState").find({ cityId: 2000, worldId: "us145", "lastReportedBy._id": userId }),
    db.collection("cityState").find({
      worldId: "us145",
      cityId: { $in: seededCityIds },
      $or: [
        { "lastReportedBy._id": userId },
        { teamId: teamObjectId, allianceId: 77 },
      ],
    }),
    db.collection("cityState").find({ worldId: "us145", "lastReportedBy._id": userId, allianceId: 77 }),
    db.collection("teams").find({ worldId: "us145", allianceId: 77 }),
    db.collection("teamMemberships").find({ worldId: "us145", userId: userObjectId }),
    db.collection("teamMemberships").find({ teamId: teamObjectId, role: "leader", userId: userObjectId }),
    db.collection("teamMemberships").find({ userId: userObjectId }),
    db.collection("teamInvites").find({ codeHash: hashInviteCode(createdInvite.code) }),
    db.collection("teamInvites").find({ teamId: teamObjectId }).sort({ createdAt: -1 }),
    db.collection("suppressedPlayers").find({
      $or: [{ worldId: "us145", playerId: { $in: [999, 888] } }],
    }),
    db.collection("refreshTokens").find({ tokenHash: hashRefreshToken(refreshToken) }),
    db.collection("refreshTokens").find({ previousTokenHash: hashRefreshToken("probe-prev") }),
    db.collection("refreshTokens").find({ userId: userObjectId }).sort({ lastUsedAt: -1 }),
  ];

  let collscanCount = 0;
  let maxSelectivity = 0;
  for (const cursor of queries) {
    const exp = await cursor.explain("executionStats");
    const stages = collectStages(exp.queryPlanner?.winningPlan);
    if (stages.includes("COLLSCAN")) collscanCount += 1;
    const examined = exp.executionStats?.totalDocsExamined ?? 0;
    const returned = exp.executionStats?.nReturned ?? 0;
    const ratio = examined / Math.max(1, returned);
    if (ratio > maxSelectivity) maxSelectivity = ratio;
  }

  return {
    apiSingleP95Ms: percentile(singleLatencies, 95),
    apiBatch50P95Ms: percentile(batchLatencies, 95),
    apiLastP95Ms: percentile(lastLatencies, 95),
    apiCityStates500P95Ms: percentile(cityStates500Latencies, 95),
    collscanCount,
    maxSelectivity,
  };
}

async function measureBrowserPerf({ browser, localOrigin, token }) {
  const page = await browser.newPage({ width: 1440, height: 900 });
  const consoleErrors = [];
  const exceptions = [];
  const httpErrors = [];

  const offConsole = browser.cdp.on("Runtime.consoleAPICalled", (p, sid) => {
    if (sid !== page.sessionId || p.type !== "error") return;
    consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
  });
  const offEx = browser.cdp.on("Runtime.exceptionThrown", (p, sid) => {
    if (sid !== page.sessionId) return;
    exceptions.push(
      p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "Exception",
    );
  });

  const offBridge = await attachGrepolisNetworkBridge({
    cdp: browser.cdp,
    sessionId: page.sessionId,
    localApiOrigin: localOrigin,
    mockHtml: MOCK_HTML,
    onHttpResponse: ({ url, status }) => {
      if (status >= 400) httpErrors.push(`${status} ${url}`);
    },
  });

  try {
    await page.navigate("https://us145.grepolis.com/game/index");

    // Pre-populate consented token, enable curator + perf instrumentation BEFORE script boot
    await page.evaluate(`(() => {
      localStorage.setItem("gt_auth_token", ${JSON.stringify(token)});
      window.__GTME_PERF__ = true;
      window.__MOCK_GREPOLIS__.setCurator(true);
      window.__MOCK_GREPOLIS__.openDefenseTab(20);
      window.__LONG_TASKS__ = [];
      if (typeof PerformanceObserver !== "undefined") {
        try {
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              if (entry.duration > 50) window.__LONG_TASKS__.push(entry.duration);
            }
          }).observe({ type: "longtask", buffered: true });
        } catch {}
      }
    })()`);

    // 1. Measure script boot/init time
    const bootMs = await page.evaluate(`(() => new Promise((resolve, reject) => {
      const t0 = performance.now();
      const s = document.createElement("script");
      s.src = "https://magiceye.grasstouchers.gg/grass-touchers.js";
      s.onload = () => {
        const elapsed = (window.__GTME_PERF__ && typeof window.__GTME_PERF__.bootMs === "number")
          ? window.__GTME_PERF__.bootMs
          : (performance.now() - t0);
        resolve(elapsed);
      };
      s.onerror = () => reject(new Error("Failed to load grass-touchers.js"));
      document.head.appendChild(s);
    }))()`);

    await waitForCondition(
      () =>
        page.evaluate(
          `Boolean(document.getElementById("gt-index-troops-btn-defense") && document.getElementById("gt-stale-indicator"))`,
        ),
      { label: "script UI initialized" },
    );

    // 2. MutationObserver stress burst: 500 muts/s for 3s (1,500 mutations across 60 × 50ms ticks)
    const burstResult = await page.evaluate(`(async () => {
      performance.clearMeasures("gtme:observer-flush");
      window.__LONG_TASKS__ = [];
      const sink = document.createElement("div");
      sink.id = "gt-perf-mutation-sink";
      sink.style.display = "none";
      document.body.appendChild(sink);

      const ticks = 60;
      const mutsPerTick = 25; // 25 * 20 ticks/sec = 500 muts/s for 3s
      for (let t = 0; t < ticks; t++) {
        for (let m = 0; m < mutsPerTick; m++) {
          const el = document.createElement("span");
          el.textContent = String(t * mutsPerTick + m);
          sink.appendChild(el);
        }
        sink.textContent = "";
        await new Promise((r) => setTimeout(r, 50));
      }
      // Allow final animation frame to flush
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      sink.remove();

      const measures = performance.getEntriesByName("gtme:observer-flush");
      const totalJsMs = measures.reduce((sum, e) => sum + e.duration, 0);
      return {
        totalJsMs,
        flushCount: measures.length,
        longTasks: window.__LONG_TASKS__.length,
      };
    })()`);

    // 3. Scrape P95 (20 support rows) + UI interaction latency P95
    const interactionAndScrape = await page.evaluate(`(async () => {
      const uiLatencies = [];
      const scrapeTimes = [];

      // Measure Settings open/close
      for (let i = 0; i < 6; i++) {
        const t0 = performance.now();
        document.getElementById("gt-settings-btn").click();
        await new Promise((r) => requestAnimationFrame(r));
        uiLatencies.push(performance.now() - t0);
        document.getElementById("gt-settings-btn").click();
      }

      // Measure City Report open/close
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        document.getElementById("gt-city-report-btn").click();
        await new Promise((r) => requestAnimationFrame(r));
        uiLatencies.push(performance.now() - t0);
        window.__MOCK_GREPOLIS__.closeAllDialogs();
      }

      // Measure 25 scrapes across 20 support rows by clicking Index with unique troop values
      window.__GTME_PERF__.scrapeSamplesMs = [];
      for (let i = 0; i < 15; i++) {
        const unitVal = document.querySelector('.nui_units_box .unit[data-type="sword"] .value');
        if (unitVal) unitVal.textContent = String(300 + i);
        const t0 = performance.now();
        document.getElementById("gt-index-troops-btn-defense").click();
        await new Promise((r) => requestAnimationFrame(r));
        uiLatencies.push(performance.now() - t0);
        await new Promise((r) => setTimeout(r, 25));
      }

      for (const s of window.__GTME_PERF__.scrapeSamplesMs) {
        scrapeTimes.push(s);
      }

      return { uiLatencies, scrapeTimes };
    })()`);

    // 4. Memory: Detached DOM nodes after 20x open/close Defense tab + City Report
    await page.evaluate(`(() => {
      window.__MOCK_GREPOLIS__.closeDefenseTab();
      window.__MOCK_GREPOLIS__.closeAllDialogs();
    })()`);
    // Warm one cycle so lazy resources (e.g. pop-shake styles, caches) settle before baseline
    await page.evaluate(`(async () => {
      window.__MOCK_GREPOLIS__.openDefenseTab(10);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      window.__MOCK_GREPOLIS__.closeDefenseTab();
      document.getElementById("gt-city-report-btn").click();
      await new Promise((r) => setTimeout(r, 40));
      window.__MOCK_GREPOLIS__.closeAllDialogs();
    })()`);

    await browser.cdp.send("HeapProfiler.collectGarbage", {}, page.sessionId);
    const countersBefore = await browser.cdp.send("Memory.getDOMCounters", {}, page.sessionId);

    await page.evaluate(`(async () => {
      for (let i = 0; i < 20; i++) {
        window.__MOCK_GREPOLIS__.openDefenseTab(10);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        window.__MOCK_GREPOLIS__.closeDefenseTab();
        document.getElementById("gt-city-report-btn").click();
        await new Promise((r) => setTimeout(r, 20));
        window.__MOCK_GREPOLIS__.closeAllDialogs();
      }
    })()`);
    await new Promise((r) => setTimeout(r, 150));
    await browser.cdp.send("HeapProfiler.collectGarbage", {}, page.sessionId);
    const countersAfter = await browser.cdp.send("Memory.getDOMCounters", {}, page.sessionId);
    const detachedNodeDelta = Math.max(0, (countersAfter.nodes ?? 0) - (countersBefore.nodes ?? 0));

    // 5. Memory: JS heap growth across 20x city switches + advisor toggles
    await browser.cdp.send("HeapProfiler.collectGarbage", {}, page.sessionId);
    const heapBefore = await browser.cdp.send("Runtime.getHeapUsage", {}, page.sessionId);

    await page.evaluate(`(async () => {
      for (let i = 0; i < 20; i++) {
        window.__MOCK_GREPOLIS__.setCurator(i % 2 === 0);
        window.__MOCK_GREPOLIS__.switchCity(101 + (i % 3), "City " + i, { sword: 100 + i });
        await new Promise((r) => requestAnimationFrame(r));
      }
      window.__MOCK_GREPOLIS__.setCurator(true);
    })()`);
    await new Promise((r) => setTimeout(r, 150));
    await browser.cdp.send("HeapProfiler.collectGarbage", {}, page.sessionId);
    const heapAfter = await browser.cdp.send("Runtime.getHeapUsage", {}, page.sessionId);
    const heapGrowthMb = Math.max(0, (heapAfter.usedSize - heapBefore.usedSize) / (1024 * 1024));

    return {
      bootMs,
      mutationBurstJsMs: burstResult.totalJsMs,
      longTasks: burstResult.longTasks,
      scrapeP95Ms: percentile(interactionAndScrape.scrapeTimes, 95),
      uiLatencyP95Ms: percentile(interactionAndScrape.uiLatencies, 95),
      detachedNodeDelta,
      heapGrowthMb,
      errorCount: consoleErrors.length + exceptions.length + httpErrors.length,
      errors: [...consoleErrors, ...exceptions, ...httpErrors],
    };
  } finally {
    offConsole();
    offEx();
    offBridge();
    await page.close();
  }
}

/**
 * @param {{
 *   id: string,
 *   category: string,
 *   label: string,
 *   value: number,
 *   display?: string,
 *   unit: string,
 *   passMax: number,
 *   warnMax: number | null,
 *   critical?: boolean,
 *   customStatus?: "PASS" | "WARN" | "FAIL",
 * }} opts
 */
function evaluateCheck({ id, category, label, value, display, unit, passMax, warnMax, critical, customStatus }) {
  let status;
  if (customStatus) {
    status = customStatus;
  } else if (value <= passMax) {
    status = "PASS";
  } else if (warnMax != null && value <= warnMax) {
    status = "WARN";
  } else {
    status = "FAIL";
  }
  return {
    id,
    category,
    label,
    value: round(value, 2),
    display: display ?? `${round(value, 2)}${unit ? ` ${unit}` : ""}`,
    target: warnMax != null ? `<=${passMax}${unit ? ` ${unit}` : ""}` : `<=${passMax}${unit ? ` ${unit}` : ""}`,
    status,
    critical: Boolean(critical),
  };
}

function compareBaseline(metrics) {
  if (!fs.existsSync(BASELINE_PATH)) return [];
  try {
    const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
    const warnings = [];
    /** @type {Array<[string, number, number]>} */
    const thresholds = [
      ["rawBundleKb", 0.1, 1],
      ["obfBundleKb", 0.1, 1],
      ["apiSingleP95Ms", 0.25, 5],
      ["apiBatch50P95Ms", 0.25, 10],
      ["apiLastP95Ms", 0.25, 5],
      ["apiCityStates500P95Ms", 0.25, 10],
      ["mutationBurstJsMs", 0.25, 2],
      ["scrapeP95Ms", 0.25, 1],
    ];
    for (const [key, pctLimit, minFloor] of thresholds) {
      const prev = baseline.metrics?.[key];
      const curr = metrics[key];
      if (typeof prev === "number" && prev >= minFloor && typeof curr === "number") {
        const ratio = (curr - prev) / prev;
        if (ratio > pctLimit) {
          warnings.push(
            `${key} regressed by +${(ratio * 100).toFixed(1)}% (baseline ${prev} -> current ${round(curr, 2)})`,
          );
        }
      }
    }
    return warnings;
  } catch {
    return [];
  }
}

function printReport(report) {
  const pad = (s, n) => String(s).padEnd(n);
  console.log("\n=== GT Magic Eye Performance Health Report ===");
  console.log(
    `Overall: ${report.overall} | Score: ${report.score}/100 | Critical Failures: ${report.criticalFailures} | Warnings: ${report.warnings}`,
  );
  console.log("-".repeat(94));
  console.log(
    `${pad("CATEGORY", 10)} ${pad("METRIC", 44)} ${pad("VALUE", 14)} ${pad("TARGET", 12)} STATUS`,
  );
  console.log("-".repeat(94));
  for (const c of report.checks) {
    const badge = c.status === "PASS" ? "PASS" : c.status === "WARN" ? "WARN" : "FAIL*";
    console.log(
      `${pad(c.category, 10)} ${pad(c.label, 44)} ${pad(c.display, 14)} ${pad(c.target, 12)} ${badge}`,
    );
  }
  console.log("-".repeat(94));
  if (report.baselineRegressions.length > 0) {
    console.log("Baseline regressions detected:");
    for (const w of report.baselineRegressions) console.log(`  - ${w}`);
  }
  if (report.errors.length > 0) {
    console.log("Captured runtime/HTTP errors:");
    for (const e of report.errors) console.log(`  - ${e}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node scripts/perf-probe.mjs [--local] [--strict] [--strict-warn] [--json] [--write-baseline] [--chrome <path>]",
    );
    return;
  }

  let mongod;
  let server;
  let browser;

  try {
    // 1. Bundle sizes (plain + obfuscated), ending with plain prod bundle on disk
    const obfBytes = buildBundle({ obfuscate: true });
    const rawBytes = buildBundle({ obfuscate: false });
    const rawBundleKb = rawBytes / 1024;
    const obfBundleKb = obfBytes / 1024;

    // 2. Spin up local MongoDB + Express
    mongod = await MongoMemoryServer.create();
    const mongoUri = mongod.getUri();
    process.env.MONGODB_URI = mongoUri;
    process.env.MONGODB_DB = "gtme_perf_probe";
    process.env.JWT_SECRET = "perf-probe-jwt-secret-key-32bytes";

    const coldStartMs = await measureColdStartMs(mongoUri);

    await closeDb();
    await connectDb();
    await registerUser("perf_user", "PerfPass123!");
    await getDb()
      .collection("users")
      .updateOne(
        { username: "perf_user" },
        { $set: { consentedAt: new Date(), consentedPolicyVersion: CURRENT_POLICY_VERSION } },
      );
    const { token, refreshToken } = await loginUser("perf_user", "PerfPass123!");
    const user = await getDb().collection("users").findOne({ username: "perf_user" });
    const userId = String(user._id);

    const app = createApp({
      reportsRateLimit: { max: 10_000 },
      loginRateLimit: { max: 10_000 },
      refreshRateLimit: { max: 10_000 },
      cityStatesRateLimit: { max: 10_000 },
      teamJoinRateLimit: { max: 10_000 },
    });
    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = /** @type {import("node:net").AddressInfo} */ (server.address());
    const localOrigin = `http://127.0.0.1:${addr.port}`;

    // 3. Measure API + DB explain plans
    const apiDb = await measureApiAndDb({
      localOrigin,
      token,
      refreshToken,
      userId,
      userObjectId: user._id,
    });

    // 4. Measure loginSessions cap under 1,250 abandoned sessions
    clearAllSessions();
    for (let i = 0; i < MAX_SESSIONS + 250; i++) {
      storeSessionToken(`perf-abandoned-${i}`, `tok-${i}`);
    }
    const sessionCountAfterFlood = getSessionCount();
    const sessionBounded = sessionCountAfterFlood <= MAX_SESSIONS;
    clearAllSessions();

    // 5. Measure headless Chromium Grepolis runtime & memory budgets
    browser = await launchChromium({ chromePath: opts.chromePath });
    const browserMetrics = await measureBrowserPerf({ browser, localOrigin, token });

    const checks = [
      evaluateCheck({
        id: "bundle_raw",
        category: "Bundle",
        label: "Raw dist/grass-touchers.js size",
        value: rawBundleKb,
        unit: "KB",
        passMax: 120,
        warnMax: 180,
        critical: true,
      }),
      evaluateCheck({
        id: "bundle_obf",
        category: "Bundle",
        label: "Obfuscated dist/grass-touchers.js size",
        value: obfBundleKb,
        unit: "KB",
        passMax: 250,
        warnMax: 350,
        critical: true,
      }),
      evaluateCheck({
        id: "boot_ms",
        category: "Bundle",
        label: "Script boot/init time",
        value: browserMetrics.bootMs,
        unit: "ms",
        passMax: 25,
        warnMax: 50,
        critical: false,
      }),
      evaluateCheck({
        id: "mutation_burst_ms",
        category: "DOM Perf",
        label: "MutationObserver 500 muts/s burst JS",
        value: browserMetrics.mutationBurstJsMs,
        unit: "ms",
        passMax: 15,
        warnMax: 40,
        critical: true,
      }),
      evaluateCheck({
        id: "long_tasks",
        category: "DOM Perf",
        label: "Long Tasks (>50ms) during burst",
        value: browserMetrics.longTasks,
        unit: "",
        passMax: 0,
        warnMax: 1,
        critical: true,
      }),
      evaluateCheck({
        id: "scrape_p95",
        category: "DOM Perf",
        label: "Troop + Defense scrape P95 (20 rows)",
        value: browserMetrics.scrapeP95Ms,
        unit: "ms",
        passMax: 5,
        warnMax: 12,
        critical: false,
      }),
      evaluateCheck({
        id: "ui_latency_p95",
        category: "DOM Perf",
        label: "UI interaction latency P95",
        value: browserMetrics.uiLatencyP95Ms,
        unit: "ms",
        passMax: 50,
        warnMax: 100,
        critical: false,
      }),
      evaluateCheck({
        id: "detached_nodes",
        category: "Memory",
        label: "DOM node delta (20x open/close)",
        value: browserMetrics.detachedNodeDelta,
        display: `+${browserMetrics.detachedNodeDelta}`,
        unit: "",
        passMax: 5,
        warnMax: 20,
        critical: true,
      }),
      evaluateCheck({
        id: "heap_growth",
        category: "Memory",
        label: "JS heap growth (20x switches/toggles)",
        value: browserMetrics.heapGrowthMb,
        display: `+${round(browserMetrics.heapGrowthMb, 2)} MB`,
        unit: "MB",
        passMax: 5,
        warnMax: 15,
        critical: true,
      }),
      evaluateCheck({
        id: "api_single_p95",
        category: "API",
        label: "POST /api/reports (1 city) P95",
        value: apiDb.apiSingleP95Ms,
        unit: "ms",
        passMax: 80,
        warnMax: 150,
        critical: false,
      }),
      evaluateCheck({
        id: "api_batch50_p95",
        category: "API",
        label: "POST /api/reports (50-city batch) P95",
        value: apiDb.apiBatch50P95Ms,
        unit: "ms",
        passMax: 200,
        warnMax: 400,
        critical: true,
      }),
      evaluateCheck({
        id: "api_last_p95",
        category: "API",
        label: "GET /api/reports/last P95",
        value: apiDb.apiLastP95Ms,
        unit: "ms",
        passMax: 50,
        warnMax: 120,
        critical: false,
      }),
      evaluateCheck({
        id: "api_city_states_500_p95",
        category: "API",
        label: "POST /api/reports/cityStates (500) P95",
        value: apiDb.apiCityStates500P95Ms,
        unit: "ms",
        passMax: 150,
        warnMax: 300,
        critical: true,
      }),
      evaluateCheck({
        id: "db_collscan",
        category: "DB",
        label: "Hot query COLLSCAN count",
        value: apiDb.collscanCount,
        unit: "",
        passMax: 0,
        warnMax: null,
        critical: true,
      }),
      evaluateCheck({
        id: "db_selectivity",
        category: "DB",
        label: "Max index selectivity ratio",
        value: apiDb.maxSelectivity,
        unit: "x",
        passMax: 5,
        warnMax: 20,
        critical: false,
      }),
      evaluateCheck({
        id: "cold_start_ms",
        category: "Server",
        label: "Express cold-start to /api/policy/status",
        value: coldStartMs,
        unit: "ms",
        passMax: 1500,
        warnMax: 3000,
        critical: false,
      }),
      evaluateCheck({
        id: "sessions_cap",
        category: "Server",
        label: "loginSessions cap (1,250 abandoned)",
        value: sessionCountAfterFlood,
        display: `${sessionCountAfterFlood}/${MAX_SESSIONS}`,
        unit: "",
        passMax: MAX_SESSIONS,
        warnMax: null,
        critical: true,
        customStatus: sessionBounded ? "PASS" : "FAIL",
      }),
      evaluateCheck({
        id: "stability_errors",
        category: "Stability",
        label: "Console / runtime / HTTP >=400 errors",
        value: browserMetrics.errorCount,
        unit: "",
        passMax: 0,
        warnMax: null,
        critical: true,
      }),
    ];

    const earned = checks.reduce(
      (sum, c) => sum + (c.status === "PASS" ? 1 : c.status === "WARN" ? 0.6 : 0),
      0,
    );
    const score = Math.round((earned / checks.length) * 100);
    const criticalFailures = checks.filter((c) => c.critical && c.status === "FAIL").length;
    const warnings = checks.filter((c) => c.status === "WARN").length;
    const nonCriticalFailures = checks.filter((c) => !c.critical && c.status === "FAIL").length;

    let overall = "PASS";
    if (criticalFailures > 0 || score < 65) overall = "FAIL";
    else if (warnings > 0 || nonCriticalFailures > 0 || score < 85) overall = "WARN";

    const flatMetrics = {
      rawBundleKb: round(rawBundleKb, 2),
      obfBundleKb: round(obfBundleKb, 2),
      bootMs: round(browserMetrics.bootMs, 2),
      mutationBurstJsMs: round(browserMetrics.mutationBurstJsMs, 2),
      longTasks: browserMetrics.longTasks,
      scrapeP95Ms: round(browserMetrics.scrapeP95Ms, 2),
      uiLatencyP95Ms: round(browserMetrics.uiLatencyP95Ms, 2),
      detachedNodeDelta: browserMetrics.detachedNodeDelta,
      heapGrowthMb: round(browserMetrics.heapGrowthMb, 2),
      apiSingleP95Ms: round(apiDb.apiSingleP95Ms, 2),
      apiBatch50P95Ms: round(apiDb.apiBatch50P95Ms, 2),
      apiLastP95Ms: round(apiDb.apiLastP95Ms, 2),
      apiCityStates500P95Ms: round(apiDb.apiCityStates500P95Ms, 2),
      collscanCount: apiDb.collscanCount,
      maxSelectivity: round(apiDb.maxSelectivity, 2),
      coldStartMs: round(coldStartMs, 2),
      sessionCountAfterFlood,
      errorCount: browserMetrics.errorCount,
    };

    const baselineRegressions = compareBaseline(flatMetrics);

    const report = {
      measuredAt: new Date().toISOString(),
      overall,
      score,
      criticalFailures,
      warnings,
      checks,
      metrics: flatMetrics,
      baselineRegressions,
      errors: browserMetrics.errors,
    };

    if (opts.writeBaseline) {
      fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
      fs.writeFileSync(
        BASELINE_PATH,
        `${JSON.stringify({ updatedAt: report.measuredAt, score: report.score, metrics: flatMetrics }, null, 2)}\n`,
      );
    }

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReport(report);
    }

    if (opts.strict && overall === "FAIL") process.exitCode = 1;
    if (opts.strictWarn && (overall === "FAIL" || overall === "WARN")) process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise((r) => server.close(r));
    await closeDb();
    if (mongod) await mongod.stop();
  }
}

main().catch((err) => {
  console.error("[perf-probe] FAILED:", err);
  process.exit(1);
});
