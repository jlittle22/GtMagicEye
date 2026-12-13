# Review & Verification Report: Persistent Sessions via Refresh Tokens

Linked docs: `intent.md`, `spec.md`, `plan.md`

## Automated Checks
- [x] `npm run typecheck` — `tsc --noEmit` exited `0` (0 errors)
- [x] `npm run lint` — `eslint src server shared scripts build*.cjs config.cjs` exited `0` (0 errors/warnings)
- [x] `npm test` — all suites exited `0`:
  - `tests/unit`: 6 files, 35/35 tests passed (including refresh storage, expiry skew, proactive single-flight refresh, `409` grace recovery, `401` login fallback, `403` ban session suppression, `5xx` token preservation, and Settings consent-toggle refresh)
  - `tests/integration`: 2 files, 19/19 tests passed (including `refreshTokens` 4 indexes, `IXSCAN`/`EXPRESS_IXSCAN` with `0` `COLLSCAN`, `1h` access JWT + SHA-256 hashed refresh rotation, `90d` sliding clamped at `365d` ceiling, `10s` grace `409` + NTP skew tolerance, post-grace family revocation `401`, deleted-user cleanup, banned-user full revocation `403`, unconsented refresh + `428` data route enforcement, 20-session concurrency cap eviction, `POST /api/auth/refresh` rate limit `429`, and `privacyOps` cleanup/redaction)
  - `tests/build`: 1 file, 5/5 tests passed (prod/staging URL isolation, obfuscated `< 250 KB` ES2020 validity, Tampermonkey headers, `PRIVACY.md` ↔ `privacy.html` ↔ `shared/policy.js` parity)
  - `test:deploy-sync`: `test_deploy_sync.py` exited `0`
- [x] `npm run build` and `npm run build:obfuscated` — exited `0` (`140.77 KB` plain, `244.31 KB` obfuscated)

## Headless Chromium Grepolis Harness & Static Pages (`npm run test:browser`)
- [x] Plain `dist/grass-touchers.js` E2E: unauth `!` → `/login?session=` → `/login/success` → consent → Index (`204` + tooltip) → verified `gt_refresh_token` stored → expired `gt_auth_token` locally → clicked City Report → verified silent `POST /api/auth/refresh` rotated `gt_refresh_token` with `0` login modals and `0` HTTP `>= 400` → `curator` active/lapsed teardown — **PASS**
- [x] Obfuscated `dist/grass-touchers.js` E2E passes identically — **PASS**
- [x] Static pages (`/`, `/install`, `/login`, `/login/success`, `/privacy`) verified on Desktop (`1440×900`) and Mobile (`390×844`, `360×800`) with `scrollWidth <= innerWidth` and `/login` autofill attributes intact — **PASS**
- [x] Verified 0 browser console, uncaught runtime, and unexpected HTTP `>= 400` errors

## InnoGames & GDPR Compliance Audit
- [x] `curator` gate untouched; fails closed when globals/DOM missing and tears down dots cleanly on lapse
- [x] `428` consent check untouched and verified against MongoDB on every data request (revocation immediately invalidates prior JWT)
- [x] GDPR Art. 21 suppression untouched; strips opted-out players and fails closed (`500`) on lookup error
- [x] `PRIVACY.md`, `server/public/privacy.html`, and `shared/policy.js` confirmed untouched per Gate 1 decision #5; parity test green
- [x] `server/privacyOps.js` deletes `refreshTokens` in `deleteUserData`, `purgeInactiveUsers`, and `wipeAllData`, and omits `tokenHash`/`previousTokenHash` in `exportUserData`
- [x] Zero browser cookies, zero InnoGames credentials/session access, zero automated crawling

## Performance & DB Health (`perf-health`)
- Command: `.agents/skills/perf-health/scripts/check-perf.sh --local --strict` (exit `0`)
- Health Score: `98/100` (`WARN` only on pre-existing baseline raw bundle size; `0` critical failures; matches `docs/perf/baseline.json` score `98`)
- Bundle sizes: plain `140.77 KB` (baseline `137.87 KB`, `+2.1%`), obfuscated `244.31 KB` (`PASS <= 250 KB`, baseline `243.93 KB`, `+0.16%`)
- Browser metrics: boot `7.3 ms`, 500 muts/s burst `2.6 ms` (`0` Long Tasks), scrape P95 `0.3 ms`, UI latency P95 `16.7 ms`, detached nodes `+0`, heap `+0.03 MB`
- API & DB metrics: 1-city P95 `5.72 ms`, 50-city P95 `12.76 ms`, `/last` P95 `2.18 ms`, `COLLSCAN`: `0` (including `refreshTokens` `tokenHash`, `previousTokenHash`, and `{ userId, lastUsedAt }` plans), max selectivity: `1x`
- Server & stability: cold start `597.31 ms`, `loginSessions` cap `1000/1000`, errors `0`

## Reviewer Findings (`Builder != Judge`)
Independent read-only verifier subagent (`research`) audited the full worktree diff against `spec.md` and `AGENTS.md`:
- **Initial pass caught 3 concrete edge-case bugs + hardening gaps (all fixed and re-verified):**
  1. `server/auth.js`: removed `elapsedMs >= 0` lower bound on `REFRESH_ROTATION_GRACE_MS` so minor Cloud Run multi-instance NTP skew returns `409` instead of revoking the family (added regression test).
  2. `src/index.js`: added tab-scoped `accountBannedThisSession` suppression on `403` so subsequent city switches do not loop the login popup (added regression test and fixed warning-indicator ordering in `requestConsent`).
  3. `src/consentApi.js`: prevented falling through with an already-expired token or double-refreshing when proactive refresh fails in Settings (added regression test).
  4. Hardening: wrapped `navigator.locks.request` in `try/catch`, adopted sibling-tab fresh-login tokens on `401`/`400`, added deleted-user and 365d-ceiling integration assertions, switched `previousTokenHash` to `{ unique: true, sparse: true }` to eliminate MongoDB `$type` partial-index `COLLSCAN`, and made `build.cjs` obfuscation deterministic (`seed: 42`, `stringArrayThreshold: 0.6`).
- **Final independent re-verification verdict:** **PASS** (0 blocking findings; all compliance, correctness, and performance invariants verified).

## Release Gate
- Ready to deploy (`./deploy --vote-deploy --agent auth-refresh-tokens --target all --wait`): **Yes**
