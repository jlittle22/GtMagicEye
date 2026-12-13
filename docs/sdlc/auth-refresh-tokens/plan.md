# Implementation Plan: Persistent Sessions via Refresh Tokens

Linked spec: `spec.md`

---

## Affected Files

### Server & Database
- `server/database/refreshTokenDocument.js` *(new)* — Zod schema (`RefreshTokenDocument`) for the `refreshTokens` collection (`userId`, `familyId`, `tokenHash`, optional `previousTokenHash`, optional `rotatedAt`, `createdAt`, `lastUsedAt`, `expiresAt`, `maxExpiresAt`).
- `server/db.js` — Add 4 indexes on `refreshTokens`: unique `{ tokenHash: 1 }`, sparse-unique `{ previousTokenHash: 1 }`, `{ userId: 1, lastUsedAt: 1 }`, and TTL `{ expiresAt: 1 }` (`expireAfterSeconds: 0`).
- `server/auth.js` — Define auth lifetime/cap constants (`ACCESS_TOKEN_TTL = '1h'`, `REFRESH_INACTIVITY_DAYS = 90`, `REFRESH_MAX_LIFETIME_DAYS = 365`, `REFRESH_ROTATION_GRACE_MS = 10_000`, `MAX_SESSIONS_PER_USER = 20`); add SHA-256 token hashing + `crypto.randomBytes(32)` generation; update `loginUser` to create a hashed refresh session, enforce the 20-session per-user cap (evicting oldest `lastUsedAt`), and return `{ token, refreshToken }`; add `refreshUserSession(refreshToken)` implementing atomic rotation, sliding `90d` / `365d`-clamped expiry, `10s` grace-window `409`, post-grace replay family revocation (`401`), banned-user full-session revocation (`403`), deleted-user cleanup (`401`), and best-effort `users.lastLoggedInAt` update.
- `server/middleware/rateLimit.js` — Add `createRefreshLimiter(overrides = {})` (`60` req / `15m` per IP, in-memory RAM only) alongside `createLoginLimiter` and `createReportsLimiter`.
- `server/loginSessions.js` — Extend session relay store to accept and return optional `refreshToken` alongside `token` (`storeSessionToken(sessionId, token, refreshToken)` + `consumeSessionData(sessionId)` while keeping `consumeSessionToken(sessionId)` backwards-compatible) preserving `5m` TTL, single-use semantics, and `MAX_SESSIONS = 1000` cap.
- `server/index.js` — Update `createApp()` to accept `refreshRateLimit = {}`; return `{ token, refreshToken }` from `POST /api/auth/login`; relay `{ token, refreshToken? }` on `POST/GET /api/auth/session/:sessionId`; add `POST /api/auth/refresh` (rate-limited via `refreshLimiter`).
- `server/privacyOps.js` — Include `refreshTokens` cleanup in `deleteUserData` (covers `purgeInactiveUsers`) and `wipeAllData`; include non-secret session metadata (`tokenHash: 0, previousTokenHash: 0`) in `exportUserData`.
- `server/public/login.html` — Forward `{ token: data.token, refreshToken: data.refreshToken }` to `POST /api/auth/session/:sessionId` before navigating to `/login/success`.

### Userscript Client
- `src/auth.js` — Add `gt_refresh_token` `localStorage` helpers (`getStoredRefreshToken`, `setStoredRefreshToken`, `clearStoredRefreshToken`, `clearStoredAuth`); add `isTokenExpiringSoon(token, skewMs = 60_000)` helper; add `pollForSession()` returning `{ token, refreshToken }` (keeping `pollForToken()` delegating cleanly); add `requestTokenRefresh(apiBase, refreshToken)` calling `POST /api/auth/refresh` and classifying `200` / `409` / `401` / `403` / transient network or `5xx` outcomes.
- `src/index.js` — Add single-flight `ensureRefreshInFlight()` (in-tab promise + cross-tab `navigator.locks.request("gt_auth_refresh", ...)` with graceful fallback); update `authenticatedFetch()` to proactively refresh before expiry (`<= 60s`), handle reactive `401` refresh + `409` `localStorage` re-read retry + `401` fallback to `ensureLoginInFlight()` + `403` ban stop without popup loop + transient-error token preservation; store both `{ token, refreshToken }` from login popup; update `refreshAuthWarningIndicator()` to consider valid stored refresh token authenticated; share refresh helper with `requestConsent()`.
- `src/consentApi.js` & `src/ui/settingsMenu.js` — Allow Settings panel consent checkbox (`grantConsent` / `revokeConsent`) to transparently refresh an expired `1h` access token via `gt_refresh_token` before/on `401`, and keep the checkbox enabled while a refresh token is stored.

### Tests, Probes & Documentation
- `tests/unit/suppression-and-utils.test.js` — Add tests for `{ token, refreshToken }` relay in `server/loginSessions.js`.
- `tests/unit/auth-consent-flow.test.js` — Add tests for `gt_refresh_token` storage helpers, `isTokenExpiringSoon`, `pollForSession`, proactive refresh (zero `401`s), single-flight concurrent refresh deduplication, `409` multi-tab `localStorage` recovery, `401` refresh failure → login popup fallback, `403` ban clear without popup loop, transient `5xx` token preservation, legacy 7-day token without refresh token, and Settings consent toggle after `1h` token expiry.
- `tests/integration/setupDb.js` — Include `"refreshTokens"` in `clearCollections()`; update `createConsentedUser` to return `{ user, token, refreshToken }`.
- `tests/integration/api-compliance.test.js` — Add comprehensive integration suite for `POST /api/auth/login` (`1h` JWT + hashed `refreshToken` + 20-session cap eviction), `POST /api/auth/session/:id` relay, `POST /api/auth/refresh` (rotation, sliding `90d` extension clamped at `365d` ceiling, `10s` grace `409`, post-grace replay family revocation `401`, expired/ceiling `401`, banned user full revocation `403`, deleted user `401`, consent-pending refresh + `428` enforcement, IP rate limit `429`), and `privacyOps` (`deleteUserData`, `purgeInactiveUsers`, `wipeAllData`, `exportUserData` omitting hashes).
- `tests/integration/db-indexes-and-plans.test.js` — Assert all 4 `refreshTokens` indexes (including TTL `expireAfterSeconds: 0` and sparse unique `previousTokenHash`) and assert `IXSCAN`/`EXPRESS_IXSCAN` (`0` `COLLSCAN`) via `explain("executionStats")` on `tokenHash`, `previousTokenHash`, and `{ userId, lastUsedAt }` queries.
- `scripts/perf-probe.mjs` — Update `loginUser` destructuring (`const { token } = await loginUser(...)`) and add `refreshTokens` `explain()` check to the DB `COLLSCAN` scan gate.
- `scripts/verify-browser.mjs` — Extend the Chromium Grepolis E2E (plain + obfuscated bundles) to verify login stores `gt_refresh_token` alongside `gt_auth_token`, and that expiring `gt_auth_token` triggers a silent `POST /api/auth/refresh`, rotates `gt_refresh_token`, and completes the next request with `0` login popups and `0` unexpected HTTP `>= 400` responses.
- `README.md` — Update Auth flow diagram, data model (`refreshTokens`), and API reference table (`POST /api/auth/refresh`). *(Note: `PRIVACY.md`, `server/public/privacy.html`, and `shared/policy.js` are deliberately untouched per Gate 1 decision #5.)*

---

## Ordered Execution Steps

1. **Worktree Isolation & Deploy Cohort Registration (Stage 4 setup):**
   - Create isolated worktree `.agents/worktrees/auth-refresh-tokens` on branch `feat/auth-refresh-tokens` (`git worktree add -b feat/auth-refresh-tokens .agents/worktrees/auth-refresh-tokens HEAD && npm ci --prefer-offline --prefix .agents/worktrees/auth-refresh-tokens`).
   - Register in the deploy cohort: `./deploy --intend-to-vote --agent auth-refresh-tokens --target all --note "Add refresh tokens to auth system"`.
2. **Slice 1 — Database Schema, Indexes & Core Auth Service:**
   - Add `server/database/refreshTokenDocument.js`, update `server/db.js`, update `server/auth.js`, and update `server/privacyOps.js`.
   - Update `tests/integration/setupDb.js` and `tests/integration/db-indexes-and-plans.test.js`; run `npm run typecheck && npm run test:integration` to verify indexes and `IXSCAN` plans green.
3. **Slice 2 — Express Routes, Rate Limiter, Session Relay & Login Popup:**
   - Update `server/middleware/rateLimit.js`, `server/loginSessions.js`, `server/index.js`, and `server/public/login.html`.
   - Add/update unit tests (`tests/unit/suppression-and-utils.test.js`) and full API integration tests (`tests/integration/api-compliance.test.js`); run `npm test` to verify green.
4. **Slice 3 — Userscript Refresh Flow, Multi-Tab Locking & Consent Resilience:**
   - Update `src/auth.js`, `src/consentApi.js`, `src/ui/settingsMenu.js`, and `src/index.js`.
   - Add unit tests in `tests/unit/auth-consent-flow.test.js`; run `npm run verify` to confirm typecheck, lint, unit/integration/build tests, and production bundle build green.
5. **Slice 4 — Real Chromium E2E, Perf Probe, Docs & Independent Review:**
   - Update `scripts/perf-probe.mjs`, `scripts/verify-browser.mjs`, and `README.md`.
   - Run full Stage 5 verification suite (`npm run verify`, `npm run build:obfuscated`, `npm run test:browser`, `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`), run an independent read-only verifier subagent (`Builder != Judge`), and write `docs/sdlc/auth-refresh-tokens/review.md`.
6. **Slice 5 — Integration & Staging-First Synchronized Deploy (Stage 6):**
   - Rebase/fast-forward onto clean `main`, clean up worktree, push `main`, and deploy via `./deploy --vote-deploy --agent auth-refresh-tokens --target all --wait` (`staging` → live smoke-test → `prod`).

---

## Risks & Rollback

- **Key risks & mitigations:**
  1. **Multi-tab refresh collision on same Grepolis world origin** — mitigated with dual protection: client-side `navigator.locks` serialization + `localStorage` re-read, and server-side `10s` `previousTokenHash` grace window returning `409` instead of revoking the family.
  2. **MongoDB unique index collision on `previousTokenHash: null`** — prevented by omitting `previousTokenHash` until first rotation (Zod enforces optional 64-char hex string — never `null`) and using `{ unique: true, sparse: true }` so MongoDB uses `IXSCAN`/`EXPRESS_IXSCAN` on plain `{ previousTokenHash }` lookups.
  3. **Consent prompt / Settings toggle failing after `1h` access token expiry** — prevented by routing `POST/DELETE /api/consent` through the refresh helper and allowing `POST /api/auth/refresh` to mint fresh tokens for unconsented users while `requireAuth` stays fail-closed `428` on all data routes.
  4. **Existing logged-in users during rollout** — zero immediate disruption: legacy `7d` JWTs remain valid until natural expiry (no JWT claim shape change), then fall back cleanly to one final login popup.
- **Staging-first plan:** Deploy to `grass-touchers-staging` first via `./deploy --vote-deploy --agent auth-refresh-tokens --target all --wait` (which runs live smoke checks on staging before promoting to `grass-touchers` prod).
- **Rollback path:**
  - Instant Cloud Run traffic rollback:
    ```bash
    gcloud run services update-traffic grass-touchers \
      --to-revisions=<previous-revision>=100 \
      --project=grass-touchers-b9882344 --region=us-west1
    ```
  - Source rollback: `git revert` the merge commit. Existing `users`, `reports`, `cityState`, `players`, and `suppressedPlayers` schemas are untouched, so rolling back the service is completely safe and non-destructive (the unused `refreshTokens` collection auto-expires via TTL or can be dropped cleanly).

---

## Verification Commands
- `npm run typecheck`
- `npm run lint`
- `npm test`
- `npm run build && npm run build:obfuscated`
- `npm run test:browser`
- `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`
