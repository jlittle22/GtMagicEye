# Spec: Persistent Sessions via Refresh Tokens

Linked intent: `intent.md`

---

## 1. Summary & Lifetime Constants

| Parameter | Value | Rationale |
| --- | --- | --- |
| Access token TTL (`ACCESS_TOKEN_TTL`) | **`1h`** (1 hour) | Limits exposure of stateless bearer JWTs while causing at most 1 silent refresh per active hour of gameplay. Live DB checks on every request still enforce bans, deletion, and consent immediately. |
| Proactive refresh skew (`ACCESS_TOKEN_REFRESH_SKEW_MS`) | **`60s`** (60 seconds) | Refreshes slightly before JWT `exp` so routine hourly renewals succeed cleanly with **zero HTTP `401` errors** in browser console/network logs. |
| Refresh sliding inactivity TTL (`REFRESH_INACTIVITY_DAYS`) | **`90d`** (90 days) | Extends `expiresAt = min(now + 90d, maxExpiresAt)` on every successful refresh while the player stays active. |
| Refresh absolute ceiling (`REFRESH_MAX_LIFETIME_DAYS`) | **`365d`** (365 days) | Hard cap from initial login (`maxExpiresAt = createdAt + 365d`); aligns strictly within the 12-month inactive-account retention window. |
| Rotation grace window (`REFRESH_ROTATION_GRACE_MS`) | **`10s`** (10 seconds) | Absorbs multi-tab race conditions on the same Grepolis world origin without falsely revoking the session family, while rejecting replays after 10s as token reuse. |
| Concurrent sessions cap (`MAX_SESSIONS_PER_USER`) | **`20`** per account | Supports multiple worlds and devices concurrently while bounding per-user DB documents (oldest by `lastUsedAt` evicted on new login). |
| Refresh endpoint rate limit (`createRefreshLimiter`) | **`60` req / `15m` per IP** | In-memory RAM only (matching `loginLimiter`); protects against token-flooding while accommodating shared NAT + multiple worlds/tabs. |

---

## 2. User Journeys & Behavior

### 2.1 Primary Flows

1. **Initial Login (Popup + Cross-Origin Session Relay):**
   - Userscript detects no stored access token (or no valid refresh token after a `401`), opens `/login?session=<sessionId>`, and polls `GET /api/auth/session/:sessionId`.
   - User submits username/password on `/login` → `POST /api/auth/login` verifies credentials + ban status, creates a hashed refresh-session document in `refreshTokens` (evicting oldest active sessions if user already has `>= 20`), and returns `200 { token, refreshToken }`.
   - `/login` posts `{ token, refreshToken }` to `POST /api/auth/session/:sessionId`, then navigates to `/login/success` (preserving Chrome Password Manager save/autofill).
   - Polling userscript receives `{ token, refreshToken }` from `GET /api/auth/session/:sessionId`, stores both in `localStorage` (`gt_auth_token`, `gt_refresh_token`), clears the `!` auth warning, and proceeds to consent / API call.

2. **Silent Proactive Renewal (Happy Path During Ongoing Gameplay):**
   - Before any authenticated API request (`GET /api/reports/last`, `GET /api/reports/cityState`, `POST /api/reports`, or consent toggle in Settings), the userscript inspects the decoded JWT `exp` claim of `gt_auth_token`.
   - If `gt_auth_token` is expired or within `60s` of expiring **and** `gt_refresh_token` is present in `localStorage`:
     - Acquires a single-flight refresh lock (in-tab `pendingRefresh` promise + cross-tab `navigator.locks.request("gt_auth_refresh", ...)` when available).
     - Re-reads `localStorage` inside the lock; if another tab already refreshed to a fresh non-expired access token, uses it immediately without a network call.
     - Otherwise calls `POST /api/auth/refresh` with `{ refreshToken }`.
     - Server validates the refresh token hash, confirms user exists and is not banned, atomically rotates `tokenHash` (saving old hash into `previousTokenHash` + `rotatedAt`), extends `expiresAt = min(now + 90d, maxExpiresAt)`, updates `lastUsedAt` (and best-effort `users.lastLoggedInAt`), and returns `200 { token, refreshToken }`.
     - Userscript stores both new tokens in `localStorage` and sends the API request cleanly — **zero `401` responses, zero login popups**.

3. **Reactive Renewal Fallback (`401` Recovery):**
   - If an authenticated request still returns `401` (e.g., client clock skew behind server, stale token shape, or token invalidated before local `exp`), and `gt_refresh_token` is present:
     - Userscript runs the same single-flight silent refresh once.
     - If refresh returns `200`, retries the original request once with the new access token (also handling `428` if consent is required).
     - If refresh fails permanently (`401` expired/revoked/reused), clears both `gt_auth_token` and `gt_refresh_token`, then falls back to `ensureLoginInFlight()` (opens the login modal).

### 2.2 Edge Cases & Failure Modes

| Edge Case | Expected Behavior |
| --- | --- |
| **Concurrent `401`s / proactive expirations in one tab** | Single-flight `pendingRefresh` promise deduplicates all concurrent callers into exactly **1** `POST /api/auth/refresh` request; all waiters receive the new access token and retry. |
| **Multi-tab race on the same Grepolis world origin (`us145.grepolis.com`)** | `navigator.locks` serializes refreshes across tabs so Tab B reads the fresh tokens written by Tab A without calling `/api/auth/refresh`. If `navigator.locks` is unavailable and Tab B races within `10s` of Tab A's rotation, the server matches `previousTokenHash` within `REFRESH_ROTATION_GRACE_MS` and returns **`409 { error: "token recently rotated" }`** without revoking the session; Tab B re-reads `localStorage` and retries if a newer token was written (else falls back to login). |
| **Refresh token reuse / replay after `> 10s`** | Server matches `previousTokenHash` with `now - rotatedAt > 10s`, treats it as compromised replay, **immediately deletes the session document** (revoking the entire session family), and returns `401`. |
| **User banned mid-session (`users.bannedSince != null`)** | `requireAuth` continues rejecting with `403`. Additionally, `POST /api/auth/refresh` checks `users.bannedSince`: if banned, it **deletes all `refreshTokens` for that user** and returns `403 { error: "account banned" }`. Client clears stored tokens, updates the toolbar `!` warning, and does **not** pop the login modal in a loop. |
| **User account deleted (`users` doc missing)** | `POST /api/auth/refresh` deletes the orphaned refresh token document and returns `401`. `privacyOps.deleteUserData`, `purgeInactiveUsers`, and `wipeAllData` also purge `refreshTokens`. |
| **Consent missing, withdrawn, or policy version updated (`428`)** | `POST /api/auth/refresh` does **not** block on consent — it mints a fresh access token containing the live DB `consentedAt` & `consentedPolicyVersion`. Data endpoints (`requireAuth`) still return `428` fail-closed, and the fresh token allows `POST /api/consent` (both from the consent prompt and the Settings checkbox) to succeed cleanly without forcing a password re-login. |
| **Settings panel consent checkbox toggled when access token is expired** | `grantConsent` / `revokeConsent` (or its caller) refreshes via `gt_refresh_token` if the stored access token is expired or `401`s, so withdrawing/granting consent in Settings never silently fails after 1 hour. |
| **Existing users on rollout (legacy 7-day JWT, no `gt_refresh_token`)** | Existing 7-day token continues working until it naturally expires. Once it expires/`401`s, absence of `gt_refresh_token` skips `/api/auth/refresh` and opens the standard login popup once; completing login stores both `{ token, refreshToken }`. |
| **Sliding expiry reaches 365-day ceiling or 90-day inactivity** | Server checks `now < expiresAt && now < maxExpiresAt`; once either passes, deletes the expired doc (if not yet reaped by MongoDB TTL) and returns `401`. Client clears stored tokens and prompts fresh login. |
| **Network offline / transient `5xx` during refresh** | Client does **not** clear `gt_refresh_token` or pop a login modal; request returns `null` (matching existing offline handling) so the session recovers automatically when connectivity returns. |
| **Concurrent sessions cap (`> 20` active logins)** | On `POST /api/auth/login`, after inserting the new refresh session, if the user has `> 20` docs in `refreshTokens`, evict the oldest docs sorted by `lastUsedAt: 1` so count stays `<= 20`. |
| **Administrator (`curator`) advisor lapse & Grepolis DOM missing** | Completely unaffected; staleness UI remains strictly gated fail-closed behind `src/gameAdvisors.js`. |
| **Partial-upsert `undefined` fields** | Completely unaffected; `stripUndefined()` in `server/ingestHelpers.js` is untouched. |

---

## 3. Data & Protocol Contracts

### 3.1 Shared Payload & Dedup (`shared/payload.js`, `shared/reportDedup.js`, `shared/policy.js`)
- **No changes** to `shared/payload.js`, `shared/reportDedup.js`, or `shared/policy.js`.

### 3.2 Express API Contract (`server/index.js`)

| Method & Path | Request | Response | Notes |
| --- | --- | --- | --- |
| `POST /api/auth/login` | `{ username, password }` | `200 { token, refreshToken }` (`400`/`401`/`403`/`429`) | Additive `refreshToken` field; `token` TTL changes from `7d` to `1h`. |
| `POST /api/auth/session/:sessionId` | `{ token, refreshToken? }` | `204` (`400` if `token` missing) | `refreshToken` optional for backwards compatibility; stashed in bounded in-memory `loginSessions` (5m TTL, max 1000). |
| `GET /api/auth/session/:sessionId` | — | `200 { token, refreshToken? }` (`404` until ready) | Single-use consume; includes `refreshToken` when present. |
| `POST /api/auth/refresh` *(NEW)* | `{ refreshToken }` | `200 { token, refreshToken }` | Rate-limited `60/15m` per IP. Returns `400` (missing/non-string), `401` (invalid/expired/reused/deleted user), `403` (banned user + revokes all user sessions), `409` (rotated within 10s grace window — safe multi-tab retry), `500` (DB error, fail closed). |

- `POST /api/consent` and `DELETE /api/consent`: unchanged contract (`200 { consentedAt, consentedPolicyVersion, token }`); newly minted `token` uses `1h` TTL.
- CORS: `GREPOLIS_CORS_ORIGIN` already covers `POST /api/auth/refresh` from `https://<world>.grepolis.com`.

### 3.3 MongoDB Schema & Index Impact (`server/database/`, `server/db.js`)

New collection **`refreshTokens`** validated via Zod (`server/database/refreshTokenDocument.js`):

```js
{
  userId: ObjectId,               // references users._id
  familyId: string,               // UUID identifying the login session lineage
  tokenHash: string,              // SHA-256 hex digest of active refresh token (never plaintext)
  previousTokenHash?: string,     // SHA-256 hex digest of immediately prior rotated token (omitted until first rotation)
  rotatedAt?: Date,               // timestamp of last rotation (omitted until first rotation)
  createdAt: Date,
  lastUsedAt: Date,
  expiresAt: Date,                // sliding: min(now + 90d, maxExpiresAt)
  maxExpiresAt: Date,             // hard ceiling: createdAt + 365d
}
```

Indexes created in `server/db.js` (every hot query guaranteed **`IXSCAN`**, **`0` `COLLSCAN`**):
1. `{ tokenHash: 1 }` — `{ unique: true }` (primary refresh token lookup)
2. `{ previousTokenHash: 1 }` — `{ unique: true, sparse: true }` (grace-window / reuse detection; Zod schema enforces optional 64-char hex string — never `null` — so sparse skips unrotated documents while serving plain `{ previousTokenHash }` queries via `IXSCAN` / `EXPRESS_IXSCAN`)
3. `{ userId: 1, lastUsedAt: 1 }` — per-user concurrency cap eviction, ban revocation, and account deletion cleanup
4. `{ expiresAt: 1 }` — `{ expireAfterSeconds: 0 }` (MongoDB automatic TTL purge at exact `expiresAt`)

Privacy operations (`server/privacyOps.js`):
- `deleteUserData` (and by extension `purgeInactiveUsers`) also counts & deletes `refreshTokens` where `{ userId: user._id }`.
- `wipeAllData` includes `"refreshTokens"`.
- `exportUserData` projects `refreshTokens` for `{ userId: user._id }` with `{ tokenHash: 0, previousTokenHash: 0 }` (never exporting credential hashes, mirroring `passwordHash: 0` on `users`).

### 3.4 Client Storage Impact (`src/auth.js`)
- `localStorage` keys (per Grepolis world origin, **zero cookies**):
  - `gt_auth_token` — short-lived `1h` access JWT (unchanged key)
  - `gt_refresh_token` — opaque rotated refresh token *(NEW)*
- `sessionStorage`: unchanged (`gt_consent_declined`).
- Auth warning indicator (`!`): considered authenticated when `getStoredToken()` **or** `getStoredRefreshToken()` is present (so a user with a valid refresh token doesn't see a spurious `!` warning before the first silent refresh completes).

---

## 4. InnoGames & GDPR Compliance Impact

- **InnoGames advisor gating (`curator`):** Untouched. Introduces zero cross-town aggregation or staleness UI; `src/gameAdvisors.js` fail-closed behavior remains unchanged.
- **Consent & policy version (`shared/policy.js`, `PRIVACY.md`):** Collects zero new game data, changes zero visibility/sharing rules, uses zero cookies, and enforces automatic refresh expiration (`90d` sliding / `365d` max) strictly within the existing 12-month account retention window. Per Human Gate 1 sign-off, **no edits to `PRIVACY.md`, `server/public/privacy.html`, or `CURRENT_POLICY_VERSION`**. Every authenticated data endpoint continues checking `consentedPolicyVersion === CURRENT_POLICY_VERSION` against MongoDB on every request (`428` on mismatch).
- **Non-user GDPR Art. 21 suppression (`suppressedPlayers`):** Untouched; `POST /api/reports` continues stripping opted-out players and subtracting troop counts fail-closed (`500` on lookup error).
- **No InnoGames credentials/cookies & no automated crawling:** Confirmed. Refresh tokens are solely for GT Magic Eye's own account system, stored in `localStorage` (zero cookies), never access InnoGames credentials/tokens, and perform no automated crawling.

---

## 5. Performance Budgets (`docs/perf/PERFORMANCE_BUDGETS.md`)

- Plain bundle `<= 120 KB` / obfuscated `<= 250 KB` (zero new npm dependencies; client refresh helper adds `< 2 KB` raw).
- Script boot `<= 25 ms`; `MutationObserver` 500 muts/s burst `<= 15 ms` (`0` Long Tasks `> 50 ms`).
- Troop + Defense scrape P95 `<= 5 ms`; UI interaction `<= 50 ms`.
- Memory: `<= +5` detached DOM nodes / `<= +5 MB` heap across 20× open/close & city-switch cycles (no new `setInterval` timers on the client).
- API: `POST /api/reports` 1-city P95 `<= 80 ms`, 50-city P95 `<= 200 ms`, `GET /api/reports/last` P95 `<= 50 ms`, `POST /api/auth/refresh` fast single-index lookup, **`0` `COLLSCAN`** across all collections including `refreshTokens`.
- `loginSessions` remains capped at `<= 1000` in-memory entries with `5m` TTL.
- Zero console errors, uncaught exceptions, or unexpected HTTP `>= 400` responses (proactive refresh avoids routine `401` console noise).

---

## 6. Acceptance Criteria

- [ ] `POST /api/auth/login` returns `{ token, refreshToken }` (`token` expires in `1h`), persists only SHA-256 `tokenHash` in `refreshTokens` with `expiresAt = now + 90d` and `maxExpiresAt = now + 365d`, and caps active sessions per user at `20` (evicting oldest `lastUsedAt`).
- [ ] `POST /api/auth/session/:sessionId` and `GET /api/auth/session/:sessionId` relay `{ token, refreshToken }` (while remaining backwards-compatible when `refreshToken` is omitted) and preserve single-use + `5m` TTL + `1000`-entry memory cap.
- [ ] `POST /api/auth/refresh` rotates the refresh token atomically, extends `expiresAt` by `90d` clamped at `maxExpiresAt`, returns `200 { token, refreshToken }`, rejects expired/ceiling-passed tokens with `401`, returns `409` on rotated-token replay within `10s`, revokes the session family and returns `401` on replay after `> 10s`, revokes all user sessions and returns `403` when the account is banned, returns `401` when the account is deleted, and is rate-limited (`60/15m` per IP).
- [ ] Userscript proactively refreshes before expiry (`<= 60s` skew) AND reactively recovers from `401` using single-flight locking (in-tab + `navigator.locks` when available), retries cleanly on `409` from `localStorage`, preserves refresh token on transient `5xx`/network errors, clears tokens and opens login popup on `401` refresh failure, and handles `403` ban without looping popups.
- [ ] Existing legacy users with only a 7-day JWT (no `gt_refresh_token`) continue working until expiry and then fall back cleanly to the login popup.
- [ ] Consent flow (`428` prompt and Settings panel toggle) works seamlessly when the `1h` access token has expired by refreshing silently before `POST`/`DELETE /api/consent`.
- [ ] `server/privacyOps.js` deletes `refreshTokens` in `deleteUserData`, `purgeInactiveUsers`, and `wipeAllData`, and omits `tokenHash`/`previousTokenHash` in `exportUserData`.
- [ ] All 4 indexes on `refreshTokens` exist (including `{ expiresAt: 1 }` TTL `expireAfterSeconds: 0` and sparse unique `{ previousTokenHash: 1 }`), and `explain("executionStats")` confirms `IXSCAN`/`EXPRESS_IXSCAN` with `0` `COLLSCAN` on all hot `refreshTokens` queries.
- [ ] Verified personally with `npm run typecheck`, `npm run lint`, `npm test` (unit + MongoDB/Express integration + build/policy parity + `deploy-sync`), `npm run build`, `npm run build:obfuscated`, `npm run test:browser` (including headless Chromium silent-refresh E2E on both plain & obfuscated bundles), and `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`.
