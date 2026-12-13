# Spec: Role-Scoped Batch City Intel API & Per-World Same-Alliance Teams

Linked intent: `intent.md`  
Consumer requirements: `/home/jsnl/GtMap/contracts/magic-eye/SCENARIO_ANALYSIS_API_REQUIREMENTS.md`  
Target OpenAPI version: **`1.2.0`** (`contracts/openapi.yaml`, expand-and-contract)

---

## 1. Summary & Core Parameters

| Parameter | Value | Rationale |
| --- | --- | --- |
| Max batch size (`MAX_CITY_STATES_BATCH`) | **`500`** unique `cityIds` / request | Matches GT Map chunking target (`p95 <= 300 ms`), bounds MongoDB `$in` index keys and JSON response size. |
| Batch read rate limit (`createCityStatesLimiter`) | **`120` req / `1m` per account** | Accommodates wide 5,000-city Timing Circles (10 chunks) + rapid scenario re-runs while blocking scraping. |
| Invite join rate limit (`createTeamJoinLimiter`) | **`20` req / `15m` per IP** | Blunts brute-force guessing of invite codes (in-memory RAM only, matching `loginLimiter`). |
| Invite code entropy | **96 bits** (`crypto.randomBytes(12).toString("base64url")`) | Paste-friendly (~16 chars), stored strictly as SHA-256 `codeHash` (never plaintext). |
| Invite default / max TTL | **Default `7d` (`168h`), range `1h`–`30d` (`720h`)** | Auto-purged via MongoDB TTL index on `expiresAt` (`expireAfterSeconds: 0`). |
| World/alliance scoping | **1 team per `(worldId, allianceId)`; max 1 active team per `(worldId, userId)`** | Mirrors Grepolis (one alliance per player per world) and enforces strict single-alliance isolation. |
| Support details in Phase 1 | **Omitted completely** | Phase 1 returns native `troops`, aggregate `supportTroops` (or `null`), and `observedAt` only. |

---

## 2. User Journeys & Behavior

### 2.1 Primary Flows

1. **Standard User (`own_only`) Running Scenario Analysis in GT Map:**
   - User opens a Timing Circle or Manual Pick on `us145` containing 300 towns (mix of own towns, teammates' towns, and enemy towns).
   - GT Map sends `POST /api/reports/cityStates` with `{ worldId: "us145", cityIds: [...] }` and Bearer JWT.
   - Server verifies live auth/ban/consent (`requireAuth`), checks `teamMemberships` for `{ worldId: "us145", userId }` → finds no membership or `role === "member"`.
   - Server queries `cityState` scoped strictly to `{ worldId: "us145", cityId: { $in: uniqueCityIds }, "lastReportedBy._id": req.user._id }`.
   - Returns `200` with `scope: { access: "own_only" }` and sparse `cities` map containing **only** the user's own indexed cities. Every other town (teammate, enemy, or unindexed) is silently omitted.

2. **Alliance/Team Leader (`team_leader`) Running Scenario Analysis in GT Map:**
   - Operator provisioned Team T `(worldId: "us145", allianceId: 77, name: "Grass Touchers")` via CLI and designated User L as `leader`.
   - Leader creates an invite code via `POST /api/teams/:teamId/invites` and shares it in alliance chat/Discord; teammates explicitly join via `POST /api/teams/join` with `{ code }`.
   - On join, server backfills `cityState.teamId = team._id` for that teammate's already-indexed cities on `us145` whose `allianceId === 77`, and every subsequent `POST /api/reports` by that teammate while in Team T with `allianceId === 77` stamps `cityState.teamId = team._id`.
   - When Leader L calls `POST /api/reports/cityStates` on `us145`, server checks `teamMemberships` → finds active `role: "leader"` for Team T (`allianceId: 77`).
   - Server queries `cityState` with:
     `{ worldId: "us145", cityId: { $in: uniqueCityIds }, $or: [{ "lastReportedBy._id": req.user._id }, { teamId: team._id, allianceId: team.allianceId }] }`.
   - Returns `200` with `scope: { access: "team_leader", teamId, teamName, allianceId: 77 }` and sparse `cities` map containing Leader L's own cities plus all cities tagged for Team T in Alliance 77. Enemy cities and other alliances' cities are silently omitted.

3. **Leader Managing Invite Codes:**
   - `POST /api/teams/:teamId/invites` creates a new hashed invite (optional `label`, `expiresInHours`, `maxUses`) and returns the raw `code` once.
   - `GET /api/teams/:teamId/invites` lists the team's invites (`id`, `codePrefix`, `label`, `createdAt`, `expiresAt`, `maxUses`, `useCount`, `revokedAt` — never raw codes or hashes).
   - `DELETE /api/teams/:teamId/invites/:inviteId` marks `revokedAt = now` so the invite can no longer be redeemed.
   - Non-leaders (`member` or non-members) calling any invite management endpoint receive `403`.

4. **Player Leaving a Team (`DELETE /api/teams/:teamId/membership`):**
   - Player calls `DELETE /api/teams/:teamId/membership` (or operator removes them via CLI).
   - Server deletes the player's `teamMemberships` document.
   - **Immediate effect for the leaving player:** If they were a `leader`, they immediately drop to `"own_only"` scope on that world and lose access to teammates' cities and invite management.
   - **Data retention for leaders (Gate 1 Decision #3):** Existing `cityState` snapshots already stamped `teamId: team._id` remain visible to Team T's leaders until naturally expired (90d TTL / world close), overwritten by a new report from outside Team T, or deleted via GDPR Art. 17 erasure. Any **new** reports the departed player submits via `POST /api/reports` stamp `teamId: null`, so Team T's leaders never see post-departure updates.

### 2.2 Edge Cases & Failure Modes

| Edge Case | Expected Behavior |
| --- | --- |
| **Unindexed city vs. Indexed-empty (`0` troops) city** | Unindexed (or unauthorized) `cityId` is **omitted** from `cities`. An indexed city with `0` native troops is **present** with `observedAt: "<ISO>"` and `troops: {}`. |
| **Unobserved vs. Zero `supportTroops`** | If the city was indexed with Agora Defense tab closed (`supportTroops` undefined in DB), return `supportTroops: null`. If indexed with Defense tab open and 0 support (`{}`), return `supportTroops: {}`. When `includeSupportTroops: false` or `mode: "coverage_only"`, omit `supportTroops`. |
| **Unauthorized / enemy `cityIds` in batch request** | Silently omitted from `cities` — 100% indistinguishable from unindexed cities (prevents cross-alliance coverage/user enumeration). |
| **Player switches alliances (or enemy conquers city and indexes it)** | `POST /api/reports` checks `doc.allianceId === activeTeam.allianceId`. If `doc.allianceId` is missing or differs from the team's `allianceId`, `cityState.teamId` is explicitly set to `null` (clearing any previous `teamId`), so neither new-alliance cities nor enemy-conquered re-indexed cities ever leak to the old team. |
| **Player already indexed cities in Alliance 77 before joining Team T** | `POST /api/teams/join` (and admin CLI `create`/`add-member`) backfills `teamId = team._id` on caller's existing `cityState` docs matching `{ worldId: team.worldId, "lastReportedBy._id": userIdStr, allianceId: team.allianceId }`. |
| **Duplicate or out-of-range `cityIds` / uppercase `worldId`** | `worldId` normalized to lowercase (`^[a-z0-9]+$`). Duplicate `cityIds` deduplicated server-side before querying; empty array, non-integer `cityId`, or `cityIds.length > 500` returns `400`. |
| **Auth / Consent / Ban errors (`401`, `403`, `428`)** | All new endpoints use `requireAuth` (live DB ban `403`, live DB `consentedPolicyVersion` check `428`, expired/invalid JWT `401`). GT Map's existing v1.1.0 refresh + consent flow handles all three cleanly. |
| **Concurrent invite joins hitting `maxUses`** | `teamInvites.findOneAndUpdate` guards atomically on `{ codeHash, revokedAt: { $exists: false }, expiresAt: { $gt: now }, $or: [{ maxUses: null }, { $expr: { $lt: ["$useCount", "$maxUses"] } }] }` with `$inc: { useCount: 1 }`; failed race returns `404 { error: "invalid or expired invite code" }`. |
| **Already in same team vs. different team on `worldId`** | Joining the same team via a valid invite is idempotent `200` (does not increment `useCount`). Joining a different team on the same `worldId` returns `409` until the user leaves their current team. |
| **Sole leader trying to leave via API** | `DELETE /api/teams/:teamId/membership` checks if any other `leader` exists for `teamId`; if caller is the sole leader, returns `409 { error: "cannot leave as the sole team leader" }` to prevent orphaned teams (operator CLI can still reassign/remove). |
| **Client aborts request (`AbortController`)** | `POST /api/reports/cityStates` is strictly read-only and idempotent; aborted sockets cause zero side effects. |
| **Userscript `curator` gate, `stripUndefined()`, and `suppressedPlayers`** | Completely preserved. `stripUndefined()` preserves explicit `teamId: null` (only stripping `undefined`), and `POST /api/reports` still strips `suppressedPlayers` fail-closed (`500`) before writing `cityState`. |

---

## 3. Data & Protocol Contracts

### 3.1 Shared Modules (`shared/`)
- **No changes** to `shared/payload.js`, `shared/reportDedup.js`, or `shared/policy.js`.

### 3.2 Express API Contract (`server/index.js` & `contracts/openapi.yaml` `v1.2.0`)

#### `POST /api/reports/cityStates` (`requireAuth`, `cityStatesLimiter`: `120/min` per account)
- **Request (`BatchCityStatesRequest`):**
  ```json
  {
    "worldId": "us145",
    "cityIds": [10123, 10124],
    "includeSupportTroops": true,
    "mode": "full"
  }
  ```
  - `worldId`: `string` matching `^[a-z0-9]+$` (normalized lowercase)
  - `cityIds`: `integer[]` (`minItems: 1`, `maxItems: 500`, each `>= 0`)
  - `includeSupportTroops`: `boolean` (optional, default `true`)
  - `mode`: `"full" | "coverage_only"` (optional, default `"full"`)
- **Response (`200 OK`, `BatchCityStatesResponse`):**
  ```json
  {
    "worldId": "us145",
    "generatedAt": "2026-12-12T17:15:00.000Z",
    "maxBatchSize": 500,
    "scope": {
      "access": "team_leader",
      "teamId": "675b...",
      "teamName": "Grass Touchers",
      "allianceId": 77
    },
    "cities": {
      "10123": {
        "cityId": 10123,
        "observedAt": "2026-12-12T14:20:00.000Z",
        "lastReportedAt": "2026-12-12T14:20:02.000Z",
        "troops": { "sword": 420, "bireme": 180 },
        "supportTroops": { "bireme": 650 }
      }
    }
  }
  ```
  - `scope`: `{ access: "own_only" }` or `{ access: "team_leader", teamId: string, teamName: string, allianceId: integer }`.
  - Per-city entry (`BatchCityStateItem`):
    - Always includes `cityId`, `observedAt` (ISO string from `lastObservedAt`), `lastReportedAt` (ISO string).
    - When `mode === "full"`: includes `troops` (`TroopCounts`), and when `includeSupportTroops !== false`: includes `supportTroops` (`TroopCounts | null`).
    - Never includes `supportDetails`, submitter username/ID, or player name.
- **Errors:** `400`, `401`, `403`, `428`, `429` (with `Retry-After` via `standardHeaders: true`), `500`.

#### Team & Invite Endpoints (all `requireAuth`)

| Method & Path | Role Required | Request | Response |
| --- | --- | --- | --- |
| `GET /api/teams` | Any consented user | Optional `?worldId=us145` | `200 { teams: TeamMembershipSummary[] }` |
| `POST /api/teams/:teamId/invites` | Active `leader` of `:teamId` (`403` otherwise) | `{ label?, expiresInHours?, maxUses? }` | `201 TeamInviteCreatedResponse` (includes raw `code` once) |
| `GET /api/teams/:teamId/invites` | Active `leader` of `:teamId` (`403` otherwise) | — | `200 { invites: TeamInviteSummary[] }` (no raw codes/hashes) |
| `DELETE /api/teams/:teamId/invites/:inviteId` | Active `leader` of `:teamId` (`403`/`404`) | — | `204` (sets `revokedAt`) |
| `POST /api/teams/join` | Any consented user (`teamJoinLimiter`: `20/15m` per IP) | `{ code }` | `200 TeamMembershipSummary` (`400`/`404`/`409`/`429`) |
| `DELETE /api/teams/:teamId/membership` | Active member of `:teamId` (`404`/`409` if sole leader) | — | `204` |

*(Admin CLI `scripts/manageTeam.js` / `npm run manage-team`: `create`, `set-role`, `remove-member`, `list`.)*

### 3.3 MongoDB Schema & Index Impact (`server/database/`, `server/db.js`)

1. **`teams`** (`server/database/teamDocument.js`):
   - Fields: `worldId`, `allianceId`, `name`, `createdAt`, `createdBy`.
   - Index: `{ worldId: 1, allianceId: 1 }` (`{ unique: true }`).
2. **`teamMemberships`** (`server/database/teamMembershipDocument.js`):
   - Fields: `teamId` (`ObjectId`), `worldId`, `userId` (`ObjectId`), `role` (`"member" | "leader"`), `joinedAt`, `invitedByCodeId` (`ObjectId`, optional).
   - Indexes:
     - `{ worldId: 1, userId: 1 }` (`{ unique: true }`) — O(1) lookup on `POST /api/reports` & `POST /api/reports/cityStates` + guarantees max 1 team per user per world.
     - `{ teamId: 1, role: 1 }` — team member/leader listing & sole-leader guard.
     - `{ userId: 1 }` — `GET /api/teams` & `privacyOps.deleteUserData`.
3. **`teamInvites`** (`server/database/teamInviteDocument.js`):
   - Fields: `teamId` (`ObjectId`), `worldId`, `codeHash` (64-char hex SHA-256), `codePrefix` (6 chars), `label` (optional), `createdByUserId` (`ObjectId`), `createdAt`, `expiresAt`, `maxUses` (`int | null`), `useCount` (`int >= 0`), `revokedAt` (optional).
   - Indexes:
     - `{ codeHash: 1 }` (`{ unique: true }`) — `IXSCAN`/`EXPRESS_IXSCAN` on `POST /api/teams/join`.
     - `{ teamId: 1, createdAt: -1 }` — leader invite listing.
     - `{ expiresAt: 1 }` (`{ expireAfterSeconds: 0 }`) — automated MongoDB TTL expiration.
4. **`cityState`** (`server/database/cityStateDocument.js` & `server/db.js`):
   - Add `teamId: z.instanceof(ObjectId).nullable().optional()`.
   - Add index `{ worldId: 1, "lastReportedBy._id": 1 }` so join backfill (`updateMany`) executes via `IXSCAN` (`0` `COLLSCAN`).
   - `POST /api/reports/cityStates` queries `{ worldId, cityId: { $in: uniqueCityIds }, ... }` using the existing `{ worldId: 1, cityId: 1 }` unique index (`IXSCAN`, `0` `COLLSCAN`).
5. **`server/privacyOps.js`:**
   - `deleteUserData` (and `purgeInactiveUsers`): deletes `teamMemberships` for `{ userId: user._id }`.
   - `purgeWorld`: deletes `teams`, `teamMemberships`, and `teamInvites` for `{ worldId }`.
   - `wipeAllData`: includes `teams`, `teamMemberships`, and `teamInvites`.
   - `exportUserData`: includes caller's `teamMemberships` (non-secret fields).

### 3.4 Client Storage Impact (`src/`)
- **No changes** to userscript `src/` storage or UI.

---

## 4. InnoGames & GDPR Compliance Impact

- **InnoGames advisor gating (`curator`):** Completely untouched (`src/gameAdvisors.js` & userscript UI unchanged).
- **Consent & policy version (`shared/policy.js`, `PRIVACY.md`):**
  - Every new endpoint enforces live MongoDB `consentedPolicyVersion === CURRENT_POLICY_VERSION` (`428`) and ban (`403`) via `requireAuth`.
  - **Policy alignment (Approved at Gate 2):** Under Gate 1 Decision #3 (*leaders retain snapshots submitted while a player was on the team even after the player leaves, though future reports are no longer shared*), [PRIVACY.md](file:///home/jsnl/GrassTouchersUserscript/PRIVACY.md) lines 94–109 (and the retention table) will be updated and `server/public/privacy.html` rebuilt via `npm run build:privacy` **without** bumping `CURRENT_POLICY_VERSION` (solo pre-launch). The updated policy accurately states that teams are live, leaving immediately revokes team/leader access and stops sharing future reports, and previously submitted in-team snapshots remain available to leaders subject to 90-day TTL, world-close purge, re-indexing outside the team, or GDPR Art. 17 erasure.
- **Non-user GDPR Art. 21 suppression (`suppressedPlayers`):** Completely preserved fail-closed (`500` on lookup error), and `supportDetails` is completely excluded from Phase 1 batch reads.
- **No InnoGames credentials/cookies & no automated crawling:** Confirmed.

---

## 5. Performance Budgets (`docs/perf/PERFORMANCE_BUDGETS.md`)

- Plain bundle `<= 120 KB` / obfuscated `<= 250 KB` (`src/` untouched; zero bundle growth).
- Script boot `<= 25 ms`; `MutationObserver` burst `<= 15 ms` (`0` Long Tasks); scrape P95 `<= 5 ms`; UI latency `<= 50 ms`; memory `<= +5` detached nodes / `<= +5 MB` heap.
- API:
  - Existing budgets preserved: `POST /api/reports` 1-city P95 `<= 80 ms`, 50-city P95 `<= 200 ms` (single `teamMemberships.findOne` by `{ worldId, userId }` adds `< 1 ms`), `GET /api/reports/last` P95 `<= 50 ms`.
  - New budget: `POST /api/reports/cityStates` (500-city batch) P95 **`<= 150 ms`** local / **`<= 300 ms`** Cloud Run (well within GT Map's `< 300 ms` target).
  - **`0` `COLLSCAN`** verified via `explain("executionStats")` across all existing collections **plus** `teams`, `teamMemberships`, `teamInvites`, and `cityState` batch/backfill queries.
- Zero console/runtime/unexpected HTTP `>= 400` errors.

---

## 6. Acceptance Criteria

- [ ] `POST /api/reports/cityStates` accepts `{ worldId, cityIds (1..500), includeSupportTroops?, mode? }`, normalizes `worldId`, deduplicates `cityIds`, rejects invalid/oversized batches (`400`), enforces `requireAuth` (`401`/`403`/`428`) and `120/min` per-account rate limit (`429`), and never returns `supportDetails`.
- [ ] Standard users (`own_only`) receive ONLY their own indexed cities; unauthorized/enemy/teammate cities are silently omitted (indistinguishable from unindexed). Indexed-empty cities return `troops: {}` + `observedAt`; unobserved support returns `supportTroops: null`.
- [ ] Active team `leader`s (`team_leader`) receive their own cities plus cities stamped with their team's `teamId` and matching `allianceId` on that `worldId` — strictly scoped per world and single alliance (never another world or alliance).
- [ ] Joining a team via `POST /api/teams/join` validates hashed invite code atomically (`maxUses`, `expiresAt`, `revokedAt`), backfills matching same-alliance `cityState.teamId`, handles same-team idempotency (`200`) and different-team conflict (`409`), and is rate-limited (`20/15m` per IP).
- [ ] Leaders can create (`201`, raw code returned once), list (`200`, no secrets), and revoke (`204`) invites on their own team; non-leaders receive `403`.
- [ ] Leaving a team (`DELETE /api/teams/:teamId/membership`) immediately removes the player's team/leader access (and guards against sole-leader orphan with `409`), preserves previously stamped `cityState.teamId` for leaders, and future reports from the departed player (or from a different `allianceId`) stamp `teamId: null`.
- [ ] Admin CLI (`scripts/manageTeam.js`) cleanly creates teams, promotes/demotes leaders/members, removes members, and lists teams.
- [ ] `server/privacyOps.js` handles `teams`, `teamMemberships`, and `teamInvites` in `deleteUserData`, `purgeInactiveUsers`, `purgeWorld`, `wipeAllData`, and `exportUserData`.
- [ ] `contracts/openapi.yaml` is updated to `v1.2.0` with all new endpoints, schemas, error envelopes, and JSON fixtures, and `tests/integration/openapi-contract.test.js` validates every response against the OpenAPI schema.
- [ ] All MongoDB indexes on `teams`, `teamMemberships`, `teamInvites`, and `cityState` exist and execute hot queries via `IXSCAN`/`EXPRESS_IXSCAN` with `0` `COLLSCAN`, and 500-city batch P95 stays well below `150 ms`.
- [ ] Verified personally with `npm run verify`, `npm run build:obfuscated`, `npm run test:browser`, `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`, and an independent read-only verifier (`Builder != Judge`).
