# Spec: <Feature Title>

Linked intent: `intent.md`

## User Journeys & Behavior
1. **Primary flow:**
2. **Edge cases & failure modes:** (concurrent `401` login race, `428` re-consent / revocation, `curator` advisor activation & lapse mid-session, missing/changed Grepolis DOM, partial-upsert `undefined` fields, network offline)

## Data & Protocol Contracts
- Shared payload / dedup impact (`shared/payload.js`, `shared/reportDedup.js`):
- Express API impact (`server/index.js`):
- MongoDB schema & index impact (`server/database/`, `server/db.js`):
- Client `localStorage` / `sessionStorage` impact:

## InnoGames & GDPR Compliance Impact
- **InnoGames advisor gating (`curator`):** Does this introduce or touch any cross-town aggregation or staleness indicator? Confirm fail-closed behavior when globals/DOM are absent.
- **Consent & policy version (`shared/policy.js`, `PRIVACY.md`):** Does this collect any new field, change retention, or change visibility? Requires `PRIVACY.md` update + `npm run build:privacy` + `CURRENT_POLICY_VERSION` bump? (Yes / No)
- **Non-user GDPR Art. 21 suppression (`suppressedPlayers`):** Confirm non-user data continues to be stripped fail-closed before storage.
- **No InnoGames credentials/cookies & no automated crawling:** Confirmed.

## Performance Budgets (`docs/perf/PERFORMANCE_BUDGETS.md`)
- Plain bundle `<= 120 KB` / obfuscated `<= 250 KB`
- Script boot `<= 25 ms`; `MutationObserver` 500 muts/s burst `<= 15 ms` (`0` Long Tasks `> 50 ms`)
- Troop + Defense scrape P95 `<= 5 ms`; UI interaction `<= 50 ms`
- Memory: `<= +5` detached DOM nodes / `<= +5 MB` heap across 20× open/close & city-switch cycles
- API: `POST /api/reports` 1-city P95 `<= 80 ms`, 50-city P95 `<= 200 ms`, `GET /api/reports/last` P95 `<= 50 ms`, `0` `COLLSCAN`
- Zero console/runtime/HTTP `>= 400` errors

## Acceptance Criteria
- [ ] Criterion 1
- [ ] Criterion 2
- [ ] Verified with unit, integration, build, Chromium harness, and `perf-health` checks
