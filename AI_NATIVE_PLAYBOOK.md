# Making `GrassTouchersUserscript` (GT Magic Eye) AI-Native

> **Purpose:** A complete, repo-tailored engineering blueprint for transforming `~/GrassTouchersUserscript` (`magiceye.grasstouchers.gg`) into an **AI-native codebase** where multiple autonomous agents can ship features in parallel with hard automated verification, real browser & backend performance regression tracking, strict InnoGames/GDPR compliance enforcement, and zero-collision synchronized deploys.
>
> This guide intentionally reuses battle-tested tooling already built and verified in **`/home/jsnl/GtMap`**, linking directly to exact source files you can copy and adapt.

---

## 0. Current Codebase Audit (What's Strong vs. What's Missing)

### Already Strong in `GrassTouchersUserscript`
- **Single deployable + clean split:** `src/` (esbuild IIFE userscript), `shared/` (Zod schemas, dedup signature, policy/retention constants shared by client & server), `server/` (Express + MongoDB Atlas), `scripts/` (user & privacy ops CLIs).
- **Explicit compliance foundations:** Fail-closed Administrator (`curator`) advisor gating ([`src/gameAdvisors.js`](src/gameAdvisors.js)), GDPR Art. 21 `suppressedPlayers` stripping & HTTP `428` consent re-verification ([`server/index.js`](server/index.js), [`shared/policy.js`](shared/policy.js)), and MongoDB TTL indexes ([`server/db.js`](server/db.js)).
- **Staging + prod Cloud Run targets** already configured in [`package.json`](package.json) and [`config.cjs`](config.cjs).

### Gaps Blocking Safe AI-Native Velocity
1. **Zero automated tests:** `package.json` has no `test`, `lint`, or typecheck scripts. An AI agent cannot verify refactors to DOM scraping, advisor gating, dedup, consent, or GDPR suppression without manual Grepolis clicking.
2. **Zero machine-readable engineering contract or SDLC gates:** No `AGENTS.md`, `CLAUDE.md`, `.agents/` skills/hooks, or staged planning workflow (`intent.md → spec.md → plan.md → Build → review.md`).
3. **Zero performance or memory regression telemetry:**
   - **Browser side:** 3 live `MutationObserver` instances ([`src/ui/troopIndexer.js`](src/ui/troopIndexer.js)), a 30s `setInterval` ([`src/gameAdvisors.js`](src/gameAdvisors.js)), and an optional obfuscation build ([`build.cjs`](build.cjs)) run directly inside Grepolis's live game tab with no budget tracking for DOM mutation CPU cost, Long Tasks, leaked listeners, or bundle bloat.
   - **Backend side:** No latency/query-plan regression checks (e.g., [`server/index.js`](server/index.js) lines 296–313 currently run an **N+1 `find().toArray()` loop** per report during 60s dedup!).
4. **Unguarded direct deploys:** `npm run deploy` / `npm run deploy:staging` invoke `gcloud run deploy` directly with no pre-deploy test/build hook, no kernel deploy lock, and no multi-agent consensus barrier.

---

## 1. Repository Engineering Contract & `.agents/` Architecture

Adopt the **vendor-agnostic `.agents/` single-source-of-truth** pattern from `GtMap` so Antigravity (`agy`), Claude Code, and any future coding agent share the exact same rules, skills, hooks, and worktree directory without duplicating config.

### Target Directory Layout
```text
GrassTouchersUserscript/
├── AGENTS.md                           # Canonical engineering contract & invariants
├── CLAUDE.md                           # Thin 8-line pointer (`@AGENTS.md`)
├── deploy                              # User-facing CLI wrapper -> ./deploy.sh
├── deploy.sh                           # Synchronized staging/prod Cloud Run deployer
├── .gitignore                          # Add `.agents/worktrees/`
├── .agents/
│   ├── hooks.json                      # Antigravity PreToolUse deploy gate hook
│   ├── scripts/
│   │   ├── deploy-sync.py              # Atomic multi-agent cohort barrier & kick-voting
│   │   ├── test_deploy_sync.py         # Unit tests for deploy-sync.py
│   │   └── pre-deploy-gate.sh          # Blocks deploys if checks/tests/builds fail
│   ├── skills/
│   │   ├── sdlc-workflow/SKILL.md      # Staged SDLC with mandatory human gates
│   │   └── perf-health/
│   │       ├── SKILL.md                # Userscript + API perf verification skill
│   │       └── scripts/check-perf.sh   # Local browser + API perf probe runner
│   └── worktrees/                      # Gitignored isolated parallel agent worktrees
├── .claude/
│   ├── settings.json                   # Thin hook bridge -> .agents/scripts/pre-deploy-gate.sh
│   └── skills -> ../.agents/skills     # Symlink (never duplicate skills)
└── docs/
    ├── perf/PERFORMANCE_BUDGETS.md     # Hard userscript + Express/MongoDB perf rubric
    └── sdlc/
        ├── WORKFLOW.md                 # Staged AI-Native SDLC process
        ├── DEPLOY_SYNC.md              # Multi-agent deploy & autonomous resolution guide
        ├── intent.template.md
        ├── spec.template.md
        ├── plan.template.md
        └── review.template.md
```

### Files to Copy Directly from `GtMap`
| Source File in `/home/jsnl/GtMap` | Destination in `~/GrassTouchersUserscript` | Adaptation Needed |
|---|---|---|
| [`AGENTS.md`](file:///home/jsnl/GtMap/AGENTS.md) | `AGENTS.md` | Replace architecture, verification commands, and non-negotiable invariants with Section 1.1 below |
| [`CLAUDE.md`](file:///home/jsnl/GtMap/CLAUDE.md) | `CLAUDE.md` | Copy verbatim (remove `web/AGENTS.md` reference) |
| [`.agents/hooks.json`](file:///home/jsnl/GtMap/.agents/hooks.json) | `.agents/hooks.json` | Copy verbatim |
| [`.claude/settings.json`](file:///home/jsnl/GtMap/.claude/settings.json) | `.claude/settings.json` | Copy verbatim |
| [`.agents/skills/sdlc-workflow/SKILL.md`](file:///home/jsnl/GtMap/.agents/skills/sdlc-workflow/SKILL.md) | `.agents/skills/sdlc-workflow/SKILL.md` | Update repo name + add InnoGames/GDPR checklist gate |
| [`docs/sdlc/WORKFLOW.md`](file:///home/jsnl/GtMap/docs/sdlc/WORKFLOW.md) | `docs/sdlc/WORKFLOW.md` | Update repo-specific commands & compliance section |
| [`docs/sdlc/intent.template.md`](file:///home/jsnl/GtMap/docs/sdlc/intent.template.md) | `docs/sdlc/intent.template.md` | Copy verbatim |
| [`docs/sdlc/spec.template.md`](file:///home/jsnl/GtMap/docs/sdlc/spec.template.md) | `docs/sdlc/spec.template.md` | Add `## InnoGames & GDPR Compliance Impact` section |
| [`docs/sdlc/plan.template.md`](file:///home/jsnl/GtMap/docs/sdlc/plan.template.md) | `docs/sdlc/plan.template.md` | Update verification commands |
| [`docs/sdlc/review.template.md`](file:///home/jsnl/GtMap/docs/sdlc/review.template.md) | `docs/sdlc/review.template.md` | Replace map checks with Grepolis harness + API + privacy checks |

### 1.1 Non-Negotiable Invariants to Put in `GrassTouchersUserscript/AGENTS.md`
Every AI agent editing this repo **must** treat these as hard release blockers:

1. **InnoGames Premium-Feature Compliance (Fail-Closed `curator` Gate):**
   - Any cross-town aggregation or staleness indicator (toolbar stale count, town-group dots, city-name red dot, Defense-tab red dot) MUST stay gated behind `src/gameAdvisors.js` (`CURATOR`).
   - If `GameDataPremium`, `Game.premium_features`, and `.advisor.curator` are unreadable, the gate **MUST return `false`** (fail closed) and cleanly remove all staleness DOM markers on lapse without page reload.
2. **GDPR & Consent Fail-Closed (`shared/policy.js`, `server/middleware/requireAuth.js`, `server/index.js`):**
   - Every authenticated data endpoint MUST verify `consentedPolicyVersion === CURRENT_POLICY_VERSION` against MongoDB on every request (HTTP `428` on mismatch; never trust JWT claims alone for revocation).
   - `POST /api/reports` MUST load `suppressedPlayers` and strip opted-out players from `supportDetails` **and** subtract their counts from `supportTroops` before writing — failing closed (`500`) if the suppression lookup errors.
   - `PRIVACY.md` is the single source of truth; changing `PRIVACY.md` or `shared/policy.js` requires running `npm run build:privacy` and passing the policy/retention parity test.
3. **Never Break `stripUndefined()` Partial-Upsert Semantics:**
   - MongoDB serializes explicit `undefined` as `null`. Partial projections (`cityState`, `players`) MUST continue stripping `undefined` keys so missing optional fields never wipe previously recorded values.
4. **Preserve Shared Client/Server Contract (`shared/`):**
   - `ReportPayload` (`shared/payload.js`) and `reportContentSignature` (`shared/reportDedup.js`) are the single contract between `src/` and `server/`. Never fork client vs. server payload or dedup logic.
5. **Protect Build Target & Obfuscation Integrity (`build.cjs`, `build-shell.cjs`, `config.cjs`):**
   - Production builds (`npm run build` / `gcp-build`) MUST embed `https://magiceye.grasstouchers.gg` and contain zero local/WSL IPs.
   - Staging builds (`DEPLOY_TARGET=staging`) MUST embed the staging URL and zero prod API URLs.
   - Both plain and `--obfuscate` bundles MUST pass runtime smoke tests.
6. **Protect the Grepolis Game Tab Performance Budget:**
   - Never attach unthrottled heavy DOM queries (`querySelectorAll` sweeps) inside broad `MutationObserver` callbacks; never leak DOM nodes, event listeners, or `setInterval` timers across city switches or dialog open/close cycles; prefix all injected DOM IDs/classes/CSS with `gt-`.
7. **Default Parallel-Agent Isolation (Git Worktrees + `./deploy`):**
   - Always create an isolated worktree under `.agents/worktrees/<slug>` before editing/testing/building (`git worktree add -b feat/<slug> .agents/worktrees/<slug> HEAD && npm ci --prefer-offline`).
   - Always coordinate deploys via `./deploy --intend-to-vote` / `--vote-deploy` — never run raw `npm run deploy` or `gcloud run deploy` from a dirty shared working tree.

---

## 2. Staged AI-Native SDLC Workflow

Follow the exact 6-stage workflow in [`GtMap/docs/sdlc/WORKFLOW.md`](file:///home/jsnl/GtMap/docs/sdlc/WORKFLOW.md) under `docs/sdlc/<feature-slug>/`, **never batching stages**:

1. **Plan (`intent.md`)** → Problem, player/alliance value, InnoGames/GDPR constraints, non-goals → **Human Gate 1**.
2. **Design (`spec.md`)** → Exact UX/API flows, edge cases (401 login race, 428 re-consent, curator lapse, Grepolis DOM missing/changed), MongoDB index/schema impact, performance budgets, acceptance criteria → **Human Gate 2**.
3. **Build Plan (`plan.md`)** → Read-only file-level blueprint, small verified slices, migration/rollback plan, verification commands → **Human Gate 3**.
4. **Build** → Implement in an isolated `.agents/worktrees/<slug>` worktree in verified slices.
5. **Verify (`review.md` + `Builder != Judge`)** → Run all automated checks (`check`, `test`, `test:integration`, `build`, `build:obfuscated`, Chromium Grepolis harness, `perf-health`), visually inspect desktop + mobile screenshots of static pages and injected UI, and run an **independent read-only verifier subagent** against `spec.md` and `AGENTS.md` invariants.
6. **Deploy & Maintain** → Vote ready via `./deploy --vote-deploy --agent <slug> --target <staging|prod|all>`. Ship `staging` first for any schema/auth/privacy/DOM-scraper change, smoke-test live staging, then promote to `prod`.

---

## 3. Rigorous Multi-Layer Testing Strategy

Add **five fast, deterministic test layers** so AI agents get immediate, unmistakable pass/fail signal on every change. Recommended tooling: **`vitest`** (fast ESM native support matching `"type": "module"`), **`happy-dom`** or **`jsdom`** (for DOM scrapers/UI), **`supertest`** + **`mongodb-memory-server`** (for zero-flake real MongoDB integration tests), and **Node 22 native CDP** (for real headless Chromium verification, zero Playwright dependency bloat).

### Recommended `package.json` Scripts
```json
{
  "scripts": {
    "typecheck": "tsc --noEmit",
    "lint": "eslint src server shared scripts build*.cjs config.cjs",
    "test:unit": "vitest run tests/unit",
    "test:integration": "vitest run tests/integration",
    "test:build": "vitest run tests/build",
    "test:browser": "node scripts/verify-browser.mjs",
    "test": "npm run test:unit && npm run test:integration && npm run test:build",
    "verify": "npm run typecheck && npm run lint && npm test && npm run build"
  }
}
```

### Layer 1 — Static Type-Checking & Linting (`< 2s`, No Rewrite Needed)
You do **not** need to rewrite `.js` files to TypeScript to give AI agents compiler-grade feedback:
- Add a `tsconfig.json` with `"allowJs": true`, `"checkJs": true`, `"noEmit": true`, `"moduleResolution": "bundler"`, `"target": "ES2022"`.
- Add ambient declarations (`types/globals.d.ts`) for build-time defines (`__API_BASE__`, `__STALE_AFTER_DAYS__`) and Grepolis globals (`window.Game`, `window.GameDataPremium`, `window.Timestamp`).
- Add ESLint with rules catching unused vars, undeclared globals, accidental `console.log` of tokens, and missing `await`s.

### Layer 2 — Fast Pure & DOM Unit Tests (`tests/unit/`, `< 2s`)
| Test Suite | Target Files | Critical Cases to Assert |
|---|---|---|
| `dedup.test.js` | `shared/reportDedup.js` | `stableStringify` key-order invariance across nested `troops`/`supportDetails`; `reportContentSignature` ignores `cityName`, `allianceId`, `observedAt`, and distinguishes 1-unit count differences |
| `payload.test.js` | `shared/payload.js`, `server/database/*.js` | Valid single & batch payloads, rejects negative/float troop counts, empty `reports: []`, missing `cityId`/`worldId`, strips unknown fields cleanly |
| `gameAdvisors.test.js` | `src/gameAdvisors.js` | All 3 detection fallbacks (`GameDataPremium.isAdvisorActivated`, `Game.premium_features`/`premium_data` vs `Timestamp.now()`, `.advisor.curator` DOM class); **`Game.premium_user === false` hard veto**; **fail-closed (`false`)** when globals/DOM missing or throwing; 30s poll transitions `active → inactive` cleanly and clears timer on stop |
| `troopIndexer.test.js` | `src/ui/troopIndexer.js` | Runs against saved **Grepolis HTML fixtures** (`tests/fixtures/grepolis-units-box.html`, `tests/fixtures/grepolis-agora-defense.html`): parses native troops, parses multi-origin support breakdown, decodes base64 `#` hash payloads (`decodeHashPayload`), ignores malformed/non-JSON hashes without throwing, ignores `#support_units` merged row, skips staleness dots when `setStaleIndicatorsEnabled(false)` |
| `auth-consent-flow.test.js` | `src/auth.js`, `src/jwt.js`, `src/consentApi.js`, `src/index.js` | Single-flight `pendingLogin` deduplicates concurrent `401`s into 1 session/modal; single-flight `pendingConsent` deduplicates concurrent `428`s; declining consent suppresses all outbound `/api/reports` calls for the session; `decodeJwtPayload` handles URL-safe base64 (`-`, `_`) without Node `Buffer` |
| `suppression-and-utils.test.js` | `server/index.js` (extract pure helpers to `server/ingestHelpers.js`), `server/loginSessions.js` | `stripUndefined` omits `undefined` while preserving `0`, `false`, `""`, `null`; `stripSuppressedSupport` removes opted-out `originPlayerId`s, subtracts exact troop counts, deletes zeroed unit keys, leaves non-opted-out supports intact; `loginSessions` single-use consume + 5-min TTL expiry |

### Layer 3 — Real MongoDB + Express API Integration Tests (`tests/integration/`, `< 8s`)
Export `createApp()` from `server/index.js` (only call `app.listen()` when run as entrypoint) so tests bind to an ephemeral port against an in-memory MongoDB (`mongodb-memory-server`):
1. **Auth & Consent Fail-Closed Matrix:**
   - Unauthenticated `POST /api/reports` & `GET /api/reports/last` → `401`.
   - Banned or unapproved user login → `403`.
   - Authenticated user with `consentedPolicyVersion: null` or outdated version → **`428`** with `{ currentVersion }`.
   - `POST /api/consent` → `200`, updates MongoDB, returns refreshed JWT, next `POST /api/reports` succeeds (`204`).
   - `DELETE /api/consent` → `200`, and reusing the **previously valid JWT** immediately returns **`428`** (proving DB-backed revocation!).
2. **Report Ingestion, 60s Dedup & Partial Upsert Integrity:**
   - First `POST /api/reports` inserts `reports` doc, upserts `cityState` (`lastReportId` matches inserted `_id`), upserts `players`.
   - Identical content within 60s with a new `cityName` skips inserting a duplicate `reports` doc, refreshes `cityState.cityName`, preserves `lastReportId`, and does **not** overwrite existing `x`/`y`/`allianceId` with `null` when omitted.
   - Changed troop count within 60s inserts a new `reports` doc and advances `cityState.lastReportId`.
3. **GDPR Art. 21 Suppression & Privacy Ops (`server/privacyOps.js`):**
   - Seed `suppressedPlayers` for `(us145, 999)` → submit report containing support from player `999` + player `888` → assert player `999` is absent from stored `reports` and `cityState`, `supportTroops` reduced by `999`'s exact units, and `888` intact.
   - Simulate DB error during `loadSuppressedPlayers` → assert **`500`** and **0 documents written** (fail closed!).
   - Test DSAR export, DSAR delete, world-close purge, and inactive-account purge in `server/privacyOps.js`.
4. **MongoDB Index, TTL & Query Plan Gate (`server/db.js`):**
   - After `connectDb()`, inspect `listIndexes()` on all 5 collections: assert every unique index exists and TTL indexes match `REPORT_RETENTION_SECONDS` (`90 * 86400`).
   - Run `.explain("executionStats")` on hot queries (`reports` 60s dedup lookup, `GET /api/reports/last`, `cityState` alliance query, `suppressedPlayers` lookup) and assert **`winningPlan` uses `IXSCAN` (zero `COLLSCAN`)**.
5. **Security & Rate-Limit Verification:**
   - CORS allows `https://us145.grepolis.com`, rejects `https://evil-grepolis.com` and `https://grepolis.com.evil.com` (test regex boundary!).
   - `express-rate-limit` honors `X-Forwarded-For` (`trust proxy = 1`) and returns `429` above threshold.
   - Oversized JSON (`> 1mb`) returns `413`.

### Layer 4 — Build Artifact, Target & Policy Parity Tests (`tests/build/`, `< 3s`)
Run against actual output of `npm run build` and `npm run build:obfuscated`:
- **Target URL isolation:**
  - `node build.cjs` (prod) → `dist/grass-touchers.js` contains `https://magiceye.grasstouchers.gg`, contains **zero** `127.0.0.1`, `localhost`, or private RFC1918 WSL IPs (`172.x`, `192.168.x`, `10.x`).
  - `DEPLOY_TARGET=staging node build.cjs` → contains `grass-touchers-staging`, contains **zero** `magiceye.grasstouchers.gg` API endpoints.
- **Tampermonkey Shell Header Integrity:**
  - `dist/grass-touchers.user.js` has valid `// ==UserScript==` metadata, `@version` matches `package.json`, `@include https://*.grepolis.com/game/*`, `@grant none`, `@updateURL` & `@downloadURL` present in prod shell and absent in dev/staging shells.
- **Obfuscation Safety:**
  - `node build.cjs --obfuscate` produces syntactically valid ES2020 JS (`new vm.Script(code)`) within the bundle size budget (`<= 250 KB`).
- **Privacy Policy Sync:**
  - `server/public/privacy.html` exists, is non-empty, contains the active `CURRENT_POLICY_VERSION` / `REPORT_RETENTION_DAYS` (`90`), and matches freshly compiled `PRIVACY.md` (prevents stale HTML shipping after editing `PRIVACY.md`).

### Layer 5 — Real Headless Chromium (CDP) Grepolis Fixture & Static UI Verification
Never rely solely on JSDOM — open a real headless Chromium browser (reusing the zero-dependency Node 22 CDP pattern from [`GtMap/web/scripts/perf-probe.mjs`](file:///home/jsnl/GtMap/web/scripts/perf-probe.mjs)):
1. **Mock Grepolis Game Harness (`tests/browser/mock-grepolis.html`):**
   - Served locally with realistic Grepolis DOM (`.nui_units_box`, `.town_name_area`, `#place_defense`, town groups list, minimap `.advisor.curator`) and mock `window.Game` / `window.GameDataPremium` / `window.Timestamp`.
   - Injects the **real built `dist/grass-touchers.js`** (test both plain and `--obfuscate` builds!) pointed at the local test Express server.
   - Exercises end-to-end:
     - Unauthenticated toolbar `!` warning → popup `/login?session=...` → real form submit → polling picks up token → consent prompt appears → accept → click **Index** → `POST /api/reports` returns `204` → toolbar green flash & `"Last indexed"` tooltip updates.
     - Flip `curator` active → staleness red dots appear; flip `curator` inactive → every staleness dot & toolbar tally tears down cleanly.
     - Capture screenshots and verify `0` console errors, `0` uncaught exceptions, and `0` unexpected HTTP `>= 400` responses.
2. **Static Pages Verification (`/`, `/install`, `/login`, `/login/success`, `/privacy`):**
   - Load every static page in Chromium on **Desktop (`1440×900`)** and **Mobile (`390×844` + `360×800`)**.
   - Assert `document.documentElement.scrollWidth <= window.innerWidth`, `0` console/HTTP errors, and Chrome password-manager autofill attributes intact on `/login` (`autocomplete="username"` / `autocomplete="current-password"`).

---

## 4. Performance Metrics & Regression Tracking (`perf-health`)

Because GT Magic Eye runs **inside a long-lived Grepolis browser tab** (often open 8+ hours with thousands of DOM mutations per minute) AND serves a **Cloud Run + MongoDB Atlas API**, track performance across **three explicit surfaces** with automated pass/warn/fail budgets.

Copy & adapt GtMap's reference implementation:
- Rubric doc: [`GtMap/docs/perf/UX_PERFORMANCE_METRICS.md`](file:///home/jsnl/GtMap/docs/perf/UX_PERFORMANCE_METRICS.md)
- Zero-dependency CDP probe: [`GtMap/web/scripts/perf-probe.mjs`](file:///home/jsnl/GtMap/web/scripts/perf-probe.mjs)
- Skill definition & runner: [`GtMap/.agents/skills/perf-health/SKILL.md`](file:///home/jsnl/GtMap/.agents/skills/perf-health/SKILL.md) and [`GtMap/.agents/skills/perf-health/scripts/check-perf.sh`](file:///home/jsnl/GtMap/.agents/skills/perf-health/scripts/check-perf.sh)

### 4.1 Userscript + Backend Performance Budget Rubric (`docs/perf/PERFORMANCE_BUDGETS.md`)

| Category | Metric | Target (`PASS`) | `WARN` | Hard Fail (`FAIL`) | Why It Matters |
|---|---|---:|---:|---:|---|
| **Bundle** | Raw `dist/grass-touchers.js` size | `<= 120 KB` | `120–180 KB` | `> 180 KB` | Fetched on every Grepolis tab reload |
| **Bundle** | Obfuscated `dist/grass-touchers.js` size | `<= 250 KB` | `250–350 KB` | `> 350 KB` | Prevents `javascript-obfuscator` config bloat |
| **Bundle** | Script boot/init time (`eval` → injected UI) | `<= 25 ms` | `25–50 ms` | `> 50 ms` | Never block Grepolis initial game load |
| **DOM Perf** | `MutationObserver` stress burst (500 muts/s for 3s) — JS task time | `<= 15 ms` total | `15–40 ms` | `> 40 ms` | Prevents stuttering during Grepolis timers & map drags |
| **DOM Perf** | Long Animation Frames / Long Tasks (`> 50 ms`) during mutation burst | `0` | `1` | `>= 2` | Protects Grepolis 60fps UI responsiveness |
| **DOM Perf** | Troop + Defense breakdown scrape P95 (20 support rows) | `<= 5 ms` | `5–12 ms` | `> 12 ms` | Instant click-to-submit feel |
| **DOM Perf** | UI interaction latency (open Settings / City Report / Index click) | `<= 50 ms` | `50–100 ms` | `> 100 ms` | Keeps injected modals snappy |
| **Memory** | Detached DOM nodes after 20× open/close Defense tab + City Report | `<= +5` | `+6..+20` | `> +20` | Prevents 8-hour tab slowdown / crash |
| **Memory** | JS heap growth across 20× city switches + advisor toggles | `<= +5 MB` | `+5..+15 MB` | `> +15 MB` | Catches listener/closure/timer leaks |
| **API** | `POST /api/reports` (1 city) P95 | `<= 80 ms` | `80–150 ms` | `> 150 ms` | Responsive index button feedback |
| **API** | `POST /api/reports` (50-city batch) P95 | `<= 200 ms` | `200–400 ms` | `> 400 ms` | **Exposes N+1 dedup query regression** (`server/index.js:296`) |
| **API** | `GET /api/reports/last` P95 | `<= 50 ms` | `50–120 ms` | `> 120 ms` | Fired on every city switch |
| **DB** | Hot query `COLLSCAN` count (`explain("executionStats")`) | `0` | — | `>= 1` | Prevents Atlas CPU spikes as `reports` grows |
| **DB** | Index selectivity (`totalDocsExamined / max(1, nReturned)`) | `<= 5` | `5–20` | `> 20` | Catches degraded compound index order |
| **Server** | Express cold-start boot to `/api/policy/status` `200` | `<= 1500 ms` | `1500–3000 ms` | `> 3000 ms` | Cloud Run scale-from-zero responsiveness |
| **Server** | `loginSessions` memory cap under 1,000 abandoned sessions | Bounded (`<= maxCap`) | — | Unbounded | Prevents OOM DoS via `/api/auth/session/:id` |
| **Stability** | Console errors / uncaught exceptions / unexpected HTTP `>= 400` | `0` | — | `>= 1` | Hard release blocker |

### 4.2 High-Value Existing Perf Hotspots to Instrument Immediately
1. **Batch dedup N+1 in [`server/index.js:296-313`](server/index.js):** Currently loops `for (const doc of docs)` and awaits a separate MongoDB `find().toArray()` per report. Replacing this with a single batched `$or` query (just like `loadSuppressedPlayers` already does at line 90!) will cut 50-city batch P95 by ~10× — and the 50-city batch benchmark above will prove it and prevent regressions.
2. **Broad `MutationObserver` callbacks in [`src/ui/troopIndexer.js`](src/ui/troopIndexer.js) (lines 513, 669, 738):** Add lightweight `performance.mark`/`measure` counters (gated behind a debug/probe flag `window.__GTME_PERF__`) + `requestAnimationFrame` / microtask debouncing so bursty Grepolis DOM updates coalesce to at most 1 DOM read per frame.
3. **CI / Local Perf Probe (`scripts/perf-probe.mjs` + `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`):**
   - Spins up local Express + `mongodb-memory-server`, serves `tests/browser/mock-grepolis.html` with freshly built `dist/grass-touchers.js`, runs the 500-mutations/s stress loop + 20× dialog/city-switch leak check + API latency & `explain()` suite, prints a scored `0–100` PASS/WARN/FAIL table (matching GtMap's UX), and exits non-zero under `--strict` on any critical failure.
   - Store a lightweight baseline JSON (`docs/perf/baseline.json`) updated on intentional improvements so regressions in bundle size (`> +10%`) or latency (`> +25%`) jump out immediately in `review.md`.

---

## 5. Multi-Agent Synchronized Deploy Coordination (Copy & Adapt from `GtMap`)

Instead of calling raw `npm run deploy` / `npm run deploy:staging` (which race when parallel agents finish together and allow shipping untested/dirty trees), copy **GtMap's battle-tested atomic deploy-sync engine** — zero external dependencies (Python 3 stdlib + kernel `flock` + Linux `inotify`), shared automatically across the root checkout and every `.agents/worktrees/*` worktree via `<git-common-dir>`.

### 5.1 Exact Files to Copy from `/home/jsnl/GtMap`

| Copy From (`/home/jsnl/GtMap/...`) | Place In (`~/GrassTouchersUserscript/...`) | Exact Adaptations |
|---|---|---|
| [`deploy`](file:///home/jsnl/GtMap/deploy) | `deploy` (`chmod +x`) | Copy verbatim |
| [`deploy.sh`](file:///home/jsnl/GtMap/deploy.sh) | `deploy.sh` (`chmod +x`) | Replace `map`/`reflector` deploy commands with `staging` (`grass-touchers-staging`) and `prod` (`grass-touchers`); enforce `staging → smoke-test → prod` order for `all`; run `npm run verify` inside the lock before `gcloud run deploy` |
| [`.agents/scripts/deploy-sync.py`](file:///home/jsnl/GtMap/.agents/scripts/deploy-sync.py) | `.agents/scripts/deploy-sync.py` | Change `VALID_TARGETS = ("staging", "prod", "all")`, `TARGET_ORDER = ("staging", "prod")`, default target `"staging"` (or `"prod"`), state dir name `"gtme-deploy-sync"`, env prefix `GTME_*`, and point runner at `./deploy.sh` |
| [`.agents/scripts/test_deploy_sync.py`](file:///home/jsnl/GtMap/.agents/scripts/test_deploy_sync.py) | `.agents/scripts/test_deploy_sync.py` | Update target names (`staging`/`prod`/`all`) and run `python3 -m unittest .agents/scripts/test_deploy_sync.py` as part of `npm test`! |
| [`.agents/scripts/pre-deploy-gate.sh`](file:///home/jsnl/GtMap/.agents/scripts/pre-deploy-gate.sh) | `.agents/scripts/pre-deploy-gate.sh` | 1. Extend token detection to ALSO intercept raw `npm run deploy`, `npm run deploy:staging`, and `gcloud run deploy` (blocking raw invocations and steering agents to `./deploy`).<br>2. Replace web/cargo gate commands at lines 249–261 with `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build`! |
| [`docs/sdlc/DEPLOY_SYNC.md`](file:///home/jsnl/GtMap/docs/sdlc/DEPLOY_SYNC.md) | `docs/sdlc/DEPLOY_SYNC.md` | Replace `map`/`reflector` examples with `staging`/`prod`/`all` |

### 5.2 How Multi-Agent Coordination Works Once Copied
1. **Register when starting work** (in your `.agents/worktrees/<slug>` worktree):
   ```bash
   ./deploy --intend-to-vote --agent <feature-slug> --target staging --note "Add batch dedup query"
   ```
2. **Send heartbeats during long tasks** (prevents peers from flagging you `STALE`):
   ```bash
   ./deploy --heartbeat --agent <feature-slug> --note "Running Chromium Grepolis harness"
   ```
3. **Vote ready only after all Stage 5 validations pass & worktree is integrated onto clean `main`:**
   ```bash
   # Run as a background command with --wait (0% CPU kernel wakeup via inotify; never sleep-poll!)
   ./deploy --vote-deploy --agent <feature-slug> --target prod --wait
   ```
   - When **100% of registered agents** vote ready, the final voter atomically holds `deploy.lock`, runs all verification gates (`typecheck`, `lint`, `test`, `build`), deploys the union of requested targets in strict **`staging` → smoke-test → `prod`** order, verifies live HTTP `200` on `/api/policy/status` + `/grass-touchers.js` + `/privacy`, and resets the cohort.
   - **Autonomous stuck-agent resolution:** Run `./deploy --status` to inspect `HEALTH` (`DEAD_PROC` / `STALE` / `ACTIVE`), PID liveness, idle time, branch, and dirty count, and resolve dead/wedged peers via strict-majority kick-voting (`./deploy --vote-kick <target> --agent <me> --reason "..."`, ties favor defender via `--vote-keep`).
   - **Crash recovery & rollback:** Kernel `flock` auto-releases on `SIGKILL`; Cloud Run instant rollback is one command:
     ```bash
     gcloud run services update-traffic grass-touchers \
       --to-revisions=<previous-revision>=100 \
       --project=grass-touchers-b9882344 --region=us-west1
     ```

### 5.3 Post-Deploy Live Smoke Check (Build Directly into `deploy.sh`)
Immediately after `gcloud run deploy` succeeds for `staging` or `prod`, `deploy.sh` should automatically verify:
1. `GET <service-url>/api/policy/status` → HTTP `200` JSON with expected `currentVersion`.
2. `GET <service-url>/grass-touchers.js` → HTTP `200`, non-empty, contains `<service-url>` and zero dev/WSL IPs.
3. `GET <service-url>/grass-touchers.user.js` → HTTP `200`, `@version` matches `package.json`.
4. `GET <service-url>/privacy` → HTTP `200` HTML.
If `staging` smoke-test fails during `./deploy ... --target all`, abort **before** touching `prod` (exit `2`, cohort preserved with votes reset).

---

## 6. Phased Implementation Roadmap (How to Execute This Blueprint)

An AI agent (or team of agents) can adopt this entire setup incrementally in **5 clean, verifiable PRs** using the SDLC workflow itself:

### Phase 1 — Contract, Worktree Isolation & SDLC Scaffolding
- [ ] Add `.agents/worktrees/` to `.gitignore`.
- [ ] Create `AGENTS.md` (with the 7 invariants in §1.1), thin `CLAUDE.md`, `.agents/skills/sdlc-workflow/SKILL.md`, and `docs/sdlc/{WORKFLOW.md,*.template.md}` copied/adapted from `GtMap`.
- [ ] Add `tsconfig.json` (`checkJs: true, noEmit: true`), `types/globals.d.ts`, and `eslint.config.mjs`; fix any real bugs surfaced by initial `typecheck`/`lint`.

### Phase 2 — Unit & Build Integrity Test Suites (`tests/unit/`, `tests/build/`)
- [ ] Install `vitest` and `happy-dom` as devDependencies.
- [ ] Extract pure ingest helpers (`stripUndefined`, `stripSuppressedSupport`) from `server/index.js` into `server/ingestHelpers.js` for clean unit testing.
- [ ] Add unit tests for `shared/reportDedup.js`, `shared/payload.js`, `src/gameAdvisors.js` (fail-closed curator gate), `src/ui/troopIndexer.js` (captured Grepolis HTML fixtures), `src/jwt.js` / `src/auth.js`, `server/ingestHelpers.js`, and `server/loginSessions.js`.
- [ ] Add `tests/build/` verifying prod/staging URL isolation, Tampermonkey headers, `--obfuscate` validity, and `PRIVACY.md` ↔ `privacy.html` ↔ `shared/policy.js` sync.

### Phase 3 — Real MongoDB + Express Integration & Compliance Suite (`tests/integration/`)
- [ ] Export `createApp()` from `server/index.js` without auto-listening on import.
- [ ] Install `supertest` and `mongodb-memory-server` as devDependencies.
- [ ] Add integration tests covering auth/consent (`401`/`403`/`428` + DB revocation), 60s dedup + partial upsert preservation, GDPR Art. 21 suppression (including fail-closed `500`), `server/privacyOps.js` DSAR/purges, CORS + rate-limit + `1mb` cap, and MongoDB index/TTL + `IXSCAN` (`0` `COLLSCAN`) assertions.

### Phase 4 — Headless Chromium Grepolis Harness & `perf-health` Skill
- [ ] Create `tests/browser/mock-grepolis.html` + `scripts/verify-browser.mjs` (CDP E2E test of built plain + obfuscated userscript, curator active/lapsed teardown, and Desktop/Mobile static page checks).
- [ ] Create `docs/perf/PERFORMANCE_BUDGETS.md`, `scripts/perf-probe.mjs`, and `.agents/skills/perf-health/{SKILL.md,scripts/check-perf.sh}` measuring all metrics in §4.1 (bundle sizes, 500-mut/s `MutationObserver` stress, memory/detached-node leak check, 50-city batch API latency, and `explain()` scan checks).
- [ ] Record initial `docs/perf/baseline.json` (and optionally fix the N+1 dedup loop in `server/index.js:296` as the first perf-driven SDLC feature!).

### Phase 5 — Synchronized `./deploy` & PreToolUse Hook Gate
- [ ] Copy & adapt `deploy`, `deploy.sh`, `.agents/scripts/deploy-sync.py`, `.agents/scripts/test_deploy_sync.py`, `.agents/scripts/pre-deploy-gate.sh`, `.agents/hooks.json`, `.claude/settings.json`, and `docs/sdlc/DEPLOY_SYNC.md` from `/home/jsnl/GtMap`.
- [ ] Add `python3 -m unittest .agents/scripts/test_deploy_sync.py` to verification gates.
- [ ] Verify hook blocks raw `npm run deploy` / `gcloud run deploy` and blocks `./deploy --vote-deploy` when a test fails, then run an end-to-end `./deploy --intend-to-vote` → `--vote-deploy --target staging` dry-run / staging smoke deploy.
