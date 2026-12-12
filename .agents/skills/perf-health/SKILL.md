---
name: perf-health
description: Measures userscript DOM/memory performance, bundle sizes, Express API latency, and MongoDB query plans for GrassTouchersUserscript (GT Magic Eye) using a headless Chromium CDP probe and in-memory MongoDB. Activate after editing src/ui/, src/gameAdvisors.js, src/index.js, server/index.js, server/db.js, server/loginSessions.js, or build.cjs, and before committing or deploying.
---

# Perf Health — Userscript & Backend Performance Verification Skill

Programmatic performance and stability gate for **GT Magic Eye** (`src/`, `server/`, `shared/`). Measures all 17 budgets in [`docs/perf/PERFORMANCE_BUDGETS.md`](../../../docs/perf/PERFORMANCE_BUDGETS.md) and compares against [`docs/perf/baseline.json`](../../../docs/perf/baseline.json).

## Prerequisites

- Node 22+ on `PATH` (handled automatically by `scripts/check-perf.sh` via nvm).
- Zero Playwright dependency: uses Node native `WebSocket` + `fetch` over Chrome DevTools Protocol with auto-discovered Chromium (`$CHROME_PATH`, Playwright cache, or system Chrome).

## Usage

### Local Pre-Ship Verification (Recommended)
```bash
.agents/skills/perf-health/scripts/check-perf.sh --local --strict
```

### Force Fresh Build / JSON Output / Update Baseline
```bash
.agents/skills/perf-health/scripts/check-perf.sh --local --build --strict
.agents/skills/perf-health/scripts/check-perf.sh --local --json
.agents/skills/perf-health/scripts/check-perf.sh --local --write-baseline
```

## Release Gate & Bottleneck Triage

- **`PASS` (`score >= 85`, 0 warnings/failures):** Safe to ship.
- **`WARN` (`score 65–84` or non-critical warning):** Inspect the flagged metric and compare against `docs/perf/baseline.json`. Do not ignore code-owned regressions (`> +10%` bundle or `> +25%` latency).
- **`FAIL` (any critical check failed or `score < 65`):** **Block commit/deploy.** Fix the root cause and re-run `--local --strict`.

### Bottleneck-to-Code Lookup

| Flagged Metric | Primary Files to Inspect |
|---|---|
| `Raw` / `Obfuscated` bundle size | `build.cjs` (`minify`, `reservedStrings`, `OBFUSCATOR_OPTIONS`), `assets/`, `src/` imports |
| `MutationObserver` burst JS / `Long Tasks` | `src/ui/troopIndexer.js` (`createCoalescedObserver`, `stampStaleDots`, `ensureButtonAt`) |
| `Troop + Defense scrape P95` | `src/ui/troopIndexer.js` (`readCurrentCityTroops`, `readCityDefenseBreakdown`, `decodeHashPayload`) |
| `DOM node delta` / `JS heap growth` | `src/ui/troopIndexer.js` (`disconnect()`), `src/ui/settingsMenu.js`, `src/ui/cityReportWindow.js`, `src/gameAdvisors.js` (`stop()`) |
| `POST /api/reports` 50-city P95 | `server/index.js` (batched `$or` dedup query, `bulkWrite` projections) |
| `COLLSCAN` / `Index selectivity` | `server/db.js` (compound indexes) & `server/index.js` (query filters) |
| `loginSessions` cap | `server/loginSessions.js` (`MAX_SESSIONS`, `sweepExpiredSessions`) |
| `Console / runtime / HTTP >=400` | Probe `Captured runtime/HTTP errors` output and `scripts/verify-browser.mjs` |
