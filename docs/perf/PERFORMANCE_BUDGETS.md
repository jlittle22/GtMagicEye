# GT Magic Eye — Performance Budgets & Regression Rubric

Because GT Magic Eye runs **inside a long-lived Grepolis browser tab** (often open 8+ hours with thousands of DOM mutations per minute) AND serves a **Cloud Run + MongoDB Atlas API**, every code change is scored against hard pass/warn/fail budgets across **Bundle**, **DOM Perf**, **Memory**, **API**, **DB**, **Server**, and **Stability**.

Run locally via:
```bash
.agents/skills/perf-health/scripts/check-perf.sh --local --strict
```

---

## Performance Budget Rubric

| Category | Metric | Target (`PASS`) | `WARN` | Hard Fail (`FAIL`) | Critical? | Why It Matters |
|---|---|---:|---:|---:|---|---|
| **Bundle** | Raw `dist/grass-touchers.js` size | `<= 120 KB` | `120–180 KB` | `> 180 KB` | Yes | Fetched on every Grepolis tab reload |
| **Bundle** | Obfuscated `dist/grass-touchers.js` size | `<= 250 KB` | `250–350 KB` | `> 350 KB` | Yes | Prevents `javascript-obfuscator` config bloat |
| **Bundle** | Script boot/init time (`eval` → injected UI) | `<= 25 ms` | `25–50 ms` | `> 50 ms` | No | Never block Grepolis initial game load |
| **DOM Perf** | `MutationObserver` stress burst (500 muts/s for 3s) — JS task time | `<= 15 ms` total | `15–40 ms` | `> 40 ms` | Yes | Prevents stuttering during Grepolis timers & map drags |
| **DOM Perf** | Long Animation Frames / Long Tasks (`> 50 ms`) during mutation burst | `0` | `1` | `>= 2` | Yes | Protects Grepolis 60fps UI responsiveness |
| **DOM Perf** | Troop + Defense breakdown scrape P95 (20 support rows) | `<= 5 ms` | `5–12 ms` | `> 12 ms` | No | Instant click-to-submit feel |
| **DOM Perf** | UI interaction latency (open Settings / City Report / Index click) | `<= 50 ms` | `50–100 ms` | `> 100 ms` | No | Keeps injected modals snappy |
| **Memory** | Detached DOM nodes after 20× open/close Defense tab + City Report | `<= +5` | `+6..+20` | `> +20` | Yes | Prevents 8-hour tab slowdown / crash |
| **Memory** | JS heap growth across 20× city switches + advisor toggles | `<= +5 MB` | `+5..+15 MB` | `> +15 MB` | Yes | Catches listener/closure/timer leaks |
| **API** | `POST /api/reports` (1 city) P95 | `<= 80 ms` | `80–150 ms` | `> 150 ms` | No | Responsive index button feedback |
| **API** | `POST /api/reports` (50-city batch) P95 | `<= 200 ms` | `200–400 ms` | `> 400 ms` | Yes | Exposes N+1 dedup query regressions |
| **API** | `GET /api/reports/last` P95 | `<= 50 ms` | `50–120 ms` | `> 120 ms` | No | Fired on every city switch |
| **API** | `POST /api/reports/cityStates` (500-city batch) P95 | `<= 150 ms` | `150–300 ms` | `> 300 ms` | Yes | Protects GT Map Scenario Analysis `< 300 ms` target |
| **DB** | Hot query `COLLSCAN` count (`explain("executionStats")`) | `0` | — | `>= 1` | Yes | Prevents Atlas CPU spikes as `reports` grows |
| **DB** | Index selectivity (`totalDocsExamined / max(1, nReturned)`) | `<= 5` | `5–20` | `> 20` | No | Catches degraded compound index order |
| **Server** | Express cold-start boot to `/api/policy/status` `200` | `<= 1500 ms` | `1500–3000 ms` | `> 3000 ms` | No | Cloud Run scale-from-zero responsiveness |
| **Server** | `loginSessions` memory cap under 1,000+ abandoned sessions | Bounded (`<= 1000`) | — | Unbounded | Yes | Prevents OOM DoS via `/api/auth/session/:id` |
| **Stability** | Console errors / uncaught exceptions / unexpected HTTP `>= 400` | `0` | — | `>= 1` | Yes | Hard release blocker |

---

## Health Score Calculation (`0–100`)

- Each of the 18 checks contributes equally to a 100-point score:
  - `PASS`: `100%` of check weight
  - `WARN`: `60%` of check weight
  - `FAIL`: `0%` of check weight
- Overall verdict:
  - **`FAIL`** if **any critical check is `FAIL`** OR overall score `< 65`.
  - **`WARN`** if no critical check failed and (`>= 1` non-critical `WARN`/`FAIL` OR score `65–84`).
  - **`PASS`** if score `>= 85` and `0` warnings/failures.
- Under `--strict`, `scripts/perf-probe.mjs` exits `1` on overall `FAIL`. Under `--strict-warn`, it exits `1` on `WARN` or `FAIL`.

---

## Baseline Regression Alerts (`docs/perf/baseline.json`)

When `docs/perf/baseline.json` exists, `scripts/perf-probe.mjs` compares current measurements against the saved baseline and flags:
- Bundle size increase `> +10%`
- Latency P95 regression `> +25%` (for metrics `>= 2 ms`)

Update the baseline intentionally after verified optimizations:
```bash
.agents/skills/perf-health/scripts/check-perf.sh --local --write-baseline
```
