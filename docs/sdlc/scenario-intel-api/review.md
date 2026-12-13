# Review & Verification Report: Role-Scoped Batch City Intel API & Per-World Same-Alliance Teams

Linked spec: `spec.md`  
Linked plan: `plan.md`

## Automated Checks
- [x] `npm run typecheck` (`tsc --noEmit` — 0 errors)
- [x] `npm run lint` (`eslint src server shared scripts build*.cjs config.cjs` — 0 warnings/errors)
- [x] `npm test`:
  - `test:unit`: **35/35 passed** (6 files)
  - `test:integration`: **37/37 passed** (4 files: `api-compliance.test.js` 17/17, `openapi-contract.test.js` 11/11, `scenario-intel-and-teams.test.js` 7/7, `db-indexes-and-plans.test.js` 2/2)
  - `test:build`: **5/5 passed** (`artifacts.test.js` — prod/staging URL isolation, obfuscated `< 250 KB` budget, Tampermonkey shells, `PRIVACY.md` ↔ `server/public/privacy.html` ↔ `shared/policy.js` parity)
  - `test:deploy-sync`: **21/21 passed** (`unittest` in `.agents/scripts`)
- [x] `npm run build` and `npm run build:obfuscated` (plain `140.77 KB`, obfuscated `244.31 KB` — zero bundle growth; `src/` untouched)

## Headless Chromium Grepolis Harness & Static Pages (`npm run test:browser`)
- [x] Plain `dist/grass-touchers.js` E2E: unauth `!` → `/login?session=` → consent → Index (`204` + green flash + tooltip) → `curator` active/lapsed teardown (`PASS`)
- [x] Obfuscated `dist/grass-touchers.js` E2E passes identically (`PASS`)
- [x] Static pages (`/`, `/install`, `/login`, `/login/success`, `/privacy`) verified on Desktop (`1440×900`) and Mobile (`390×844`, `360×800`) with `scrollWidth <= innerWidth` and `/login` autofill attributes intact (`PASS`)
- [x] Visually inspected rendered screenshots: N/A (no UI/CSS layout changes; `/privacy` copy updated and verified via Chromium desktop + mobile checks)
- [x] Verified 0 browser console, uncaught runtime, and unexpected HTTP `>= 400` errors

## InnoGames & GDPR Compliance Audit
- [x] `curator` gate fails closed when globals/DOM missing and tears down dots cleanly on lapse (`src/gameAdvisors.js` untouched; 8/8 unit tests + Chromium E2E pass)
- [x] `428` consent check verified against MongoDB on every request across all 7 new endpoints (`requireAuth`)
- [x] GDPR Art. 21 suppression strips opted-out players and fails closed (`500`) on lookup error (now canonicalizing `worldId` lowercase before suppression lookup so uppercase `"US145"` cannot bypass lowercase `suppressedPlayers`)
- [x] `PRIVACY.md` ↔ `server/public/privacy.html` ↔ `shared/policy.js` parity test green (`CURRENT_POLICY_VERSION = "2026-12-12"` intentionally not bumped per Gate 2 sign-off; updated team visibility wording accurately matches Gate 1 Decision #3)
- [x] `server/privacyOps.js` updated for `teams`, `teamMemberships`, and `teamInvites` (`exportUserData`, `deleteUserData`/`purgeInactiveUsers`, `purgeWorld`, `wipeAllData`)

## Performance & DB Health (`perf-health`)
- Command: `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`
- Health Score: **`98/100`** (`WARN` — 0 critical failures; 1 pre-existing raw bundle size warning at `140.77 KB`, unchanged from baseline because `src/` was untouched)
- Bundle sizes: plain **`140.77 KB`**, obfuscated **`244.31 KB`** (`<= 250 KB` PASS)
- Browser metrics: boot **`9 ms`**, 500 muts/s burst **`3.3 ms`** (**`0`** Long Tasks), scrape P95 **`0.2 ms`**, UI latency P95 **`19.5 ms`**, detached nodes **`+0`**, heap **`+0.03 MB`**
- API & DB metrics:
  - `POST /api/reports` (1 city) P95: **`7.16 ms`** (`<= 80 ms` PASS)
  - `POST /api/reports` (50-city batch) P95: **`16.97 ms`** (`<= 200 ms` PASS)
  - `GET /api/reports/last` P95: **`3.07 ms`** (`<= 50 ms` PASS)
  - **`POST /api/reports/cityStates` (500-city batch, `team_leader` scope) P95: `11.07 ms`** (`<= 150 ms` local PASS / `<= 300 ms` Cloud Run target)
  - `COLLSCAN`: **`0`** across all 16 hot queries spanning all 9 collections
  - Max index selectivity ratio: **`1 x`** (`<= 5 x` PASS)
  - Express cold-start: **`894.59 ms`** (`<= 1500 ms` PASS)
  - `loginSessions` cap: **`1000/1000`** (PASS)
  - Runtime/HTTP errors: **`0`** (PASS)

## Reviewer Findings (Builder != Judge)
Independent read-only audit conducted by a separate `research` subagent (2 passes: initial audit returned `CHANGES_REQUESTED` with 4 blockers; re-verification audit returned **`PASS`** after all fixes & regression tests landed):
- **Correctness / edge cases (all 4 caught & resolved):**
  1. `POST /api/reports` now normalizes `report.worldId` via `normalizeWorldId()` before `ReportDocument.parse` (returning `400` on invalid `worldId`), eliminating uppercase `"US145"` mismatches across `suppressedPlayers`, `cityState`, `players`, and `POST /api/reports/cityStates`.
  2. `leaveTeam()` now scopes `deleteOne` on `{ _id, role }` and performs a post-delete `remainingLeader` check with restore + `409`, closing the concurrent two-leader orphan TOCTOU race.
  3. Removed `backfillMemberCityStates()` from the idempotent same-team branch of `joinTeamByInviteCode()` so repeat joins cannot undo intentional `teamId: null` clearing when a player drops their alliance in-game.
  4. `POST /api/reports` now `$unset`s `supportTroops` / `supportDetails` on `cityState` whenever absent on the incoming report (while preserving `stripUndefined()` partial-upsert semantics for city metadata), eliminating stale support double-counting when re-indexing with Agora Defense tab closed.
  5. Hardened non-plain-object JSON body rejection (`400` on `[]`), `.safe()` / `Number.isSafeInteger` checks, atomic `revokeTeamInvite` filter, and `try/catch` around invite rollback.
- **Compliance (InnoGames / GDPR):** Passed. Additionally extended `deleteUserData()` to delete user-created `teamInvites` (`createdByUserId: user._id`), updated `PRIVACY.md` lines 72 & 164 for full consistency, rebuilt `server/public/privacy.html`, and kept `shared/policy.js` untouched.
- **Performance / memory regressions:** None. `POST /api/reports/cityStates` (500 cities) runs at `11.07 ms` P95 with `0 COLLSCAN` and `1x` index selectivity.

## Release Gate
- Ready to deploy (`./deploy --vote-deploy --agent scenario-intel-api --target all --wait`): **Yes**
