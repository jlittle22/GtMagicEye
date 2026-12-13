# Implementation Plan: Role-Scoped Batch City Intel API & Per-World Same-Alliance Teams

Linked spec: `spec.md`  
Linked intent: `intent.md`  
Branch / Worktree: `feat/scenario-intel-api` in `.agents/worktrees/scenario-intel-api`

---

## Affected Files

### New Server, Schema, CLI & Contract Files
- `server/database/teamDocument.js` — Zod schema for `teams` collection (`worldId`, `allianceId`, `name`, `createdAt`, `createdBy`).
- `server/database/teamMembershipDocument.js` — Zod schema for `teamMemberships` collection (`teamId`, `worldId`, `userId`, `role: "member" | "leader"`, `joinedAt`, `invitedByCodeId?`).
- `server/database/teamInviteDocument.js` — Zod schema for `teamInvites` collection (`teamId`, `worldId`, `codeHash`, `codePrefix`, `label?`, `createdByUserId`, `createdAt`, `expiresAt`, `maxUses`, `useCount`, `revokedAt?`).
- `server/teams.js` — Domain service for team CRUD, SHA-256 invite hashing/generation (`96-bit` base64url), atomic invite redemption (`maxUses`/`expiresAt`/`revokedAt` + duplicate-join race recovery), `cityState.teamId` join backfill, leader authorization checks, sole-leader departure guard, and per-world caller scope resolution (`resolveCityStatesScope`).
- `scripts/manageTeam.js` — Operator CLI (`npm run manage-team`) supporting `create`, `set-role`, `remove-member`, and `list`.
- `contracts/fixtures/batch-city-states-own.json` — Golden OpenAPI `v1.2.0` fixture (`own_only` scope, indexed-empty + unobserved-support cases).
- `contracts/fixtures/batch-city-states-leader.json` — Golden OpenAPI `v1.2.0` fixture (`team_leader` scope, full native + aggregate support counts).
- `contracts/fixtures/batch-city-states-coverage.json` — Golden OpenAPI `v1.2.0` fixture (`coverage_only` mode).
- `contracts/fixtures/teams-list.json` — Golden OpenAPI `v1.2.0` fixture (`GET /api/teams`).
- `contracts/fixtures/team-membership.json` — Golden OpenAPI `v1.2.0` fixture (`POST /api/teams/join`).
- `contracts/fixtures/team-invite-created.json` — Golden OpenAPI `v1.2.0` fixture (`POST /api/teams/:teamId/invites`).
- `contracts/fixtures/team-invites-list.json` — Golden OpenAPI `v1.2.0` fixture (`GET /api/teams/:teamId/invites`).
- `tests/integration/scenario-intel-and-teams.test.js` — Comprehensive integration test suite covering `POST /api/reports/cityStates` (both roles, sparse omission, unindexed vs empty, unobserved vs zero support, `coverage_only`, `includeSupportTroops: false`, dedup/validation/rate-limit, `supportDetails` exclusion), team invites (create/list/revoke/join/maxUses race/expiry/idempotency/conflict/rate-limit), leaving & sole-leader guard, alliance-switch `teamId: null` clearing, join backfill, `manageTeam` operations, and `privacyOps` team lifecycle.

### Modified Server, Contract, Policy, Test & Perf Files
- `server/database/cityStateDocument.js` — Add `teamId: z.instanceof(ObjectId).nullable().optional()`.
- `server/db.js` — Create `IXSCAN`-backed indexes on `teams` (`{ worldId: 1, allianceId: 1 }` unique), `teamMemberships` (`{ worldId: 1, userId: 1 }` unique, `{ teamId: 1, role: 1 }`, `{ userId: 1 }`), `teamInvites` (`{ codeHash: 1 }` unique, `{ teamId: 1, createdAt: -1 }`, `{ expiresAt: 1 }` TTL `expireAfterSeconds: 0`), and `cityState` (`{ worldId: 1, "lastReportedBy._id": 1 }` for join backfill).
- `server/middleware/rateLimit.js` — Add `createCityStatesLimiter` (`120 req / 1m` per account via `req.user.username`) and `createTeamJoinLimiter` (`20 req / 15m` per IP).
- `server/index.js` —
  - Accept optional `cityStatesRateLimit` and `teamJoinRateLimit` overrides in `createApp()`.
  - Update `POST /api/reports` `cityState` projection upsert to resolve caller's active membership for each report's `worldId` (batched per unique world) and set `teamId: team._id` when `doc.allianceId === team.allianceId` or explicit `teamId: null` otherwise (`stripUndefined()` preserves explicit `null`).
  - Add `POST /api/reports/cityStates` (`requireAuth`, `cityStatesLimiter`) with Zod request validation (`worldId` lowercased `^[a-z0-9]+$`, `cityIds` 1..500 non-negative ints deduplicated, `includeSupportTroops`, `mode`), role-scoped `cityState` query (`IXSCAN`, zero `supportDetails` projection), and `{ worldId, generatedAt, maxBatchSize, scope, cities }` response.
  - Add `GET /api/teams`, `POST /api/teams/:teamId/invites`, `GET /api/teams/:teamId/invites`, `DELETE /api/teams/:teamId/invites/:inviteId`, `POST /api/teams/join` (`teamJoinLimiter`), and `DELETE /api/teams/:teamId/membership` (all `requireAuth`, strict `ObjectId.isValid` checks returning `400`).
- `server/privacyOps.js` — Include `teamMemberships` in `exportUserData` and `deleteUserData` (which also covers `purgeInactiveUsers`), and include `teams`, `teamMemberships`, and `teamInvites` in `purgeWorld` and `wipeAllData`.
- `contracts/openapi.yaml` — Expand-and-contract bump `info.version` from `1.1.0` to `1.2.0`; document all 7 new operations, schemas (`BatchCityStatesRequest`, `BatchCityStatesResponse`, `BatchCityStatesScope`, `OwnOnlyScope`, `TeamLeaderScope`, `BatchCityStateItem`, `TeamMembershipSummary`, `TeamsListResponse`, `CreateTeamInviteRequest`, `TeamInviteSummary`, `TeamInviteCreatedResponse`, `TeamInvitesListResponse`, `JoinTeamRequest`), and error envelopes.
- `PRIVACY.md` & `server/public/privacy.html` (rebuilt via `npm run build:privacy`) — Update team visibility wording to match Gate 1 Decision #3 (leaving immediately revokes team/leader access and stops sharing future reports; prior in-team snapshots remain available to leaders subject to 90d TTL / world-close purge / GDPR Art. 17 erasure) and mention team collections & rate-limit windows in the retention table; **do not** bump `CURRENT_POLICY_VERSION` in `shared/policy.js`.
- `package.json` — Add `"manage-team": "node scripts/manageTeam.js"` script.
- `README.md` — Document `POST /api/reports/cityStates`, team/invite endpoints, and `npm run manage-team`.
- `tests/integration/setupDb.js` — Clear `teams`, `teamMemberships`, and `teamInvites` in `clearCollections()`.
- `tests/integration/openapi-contract.test.js` — Add live HTTP contract validation for all 7 new operations (every documented status code) and register the 7 new golden fixtures in `fixtureSchemas`.
- `tests/integration/db-indexes-and-plans.test.js` — Verify all new unique/compound/TTL indexes across all 9 collections and `explain("executionStats")` `IXSCAN`/`EXPRESS_IXSCAN` (`0 COLLSCAN`) for batch `cityState` (`own_only` & `team_leader`), join backfill, `teamMemberships` (`{ worldId, userId }`, `{ teamId, role }`, `{ userId }`), `teams` (`{ worldId, allianceId }`), and `teamInvites` (`{ codeHash }`, `{ teamId, createdAt }`).
- `scripts/perf-probe.mjs` — Add `POST /api/reports/cityStates` (500-city batch) P95 measurement (`<= 150 ms` PASS / `<= 300 ms` WARN) and add `explain("executionStats")` checks for all new hot queries (`cityState` batch & backfill, `teams`, `teamMemberships`, `teamInvites`) to guarantee `0 COLLSCAN`.
- `docs/perf/PERFORMANCE_BUDGETS.md` — Document the new `POST /api/reports/cityStates` (500-city batch) P95 budget.

*(Unchanged: `src/`, `shared/`, `build*.cjs`, `config.cjs`, `server/middleware/requireAuth.js`, `server/auth.js`, `server/ingestHelpers.js`.)*

---

## Ordered Execution Steps

1. **Worktree Isolation & Deploy Registration:**
   - Create isolated git worktree `git worktree add -b feat/scenario-intel-api .agents/worktrees/scenario-intel-api HEAD`, move `docs/sdlc/scenario-intel-api/` into the worktree so the root checkout stays clean, and install dependencies (`npm ci --prefer-offline --prefix .agents/worktrees/scenario-intel-api`).
   - Register intent with `./deploy --intend-to-vote --agent scenario-intel-api --target all --note "Add role-scoped batch cityStates intel API and per-world teams"`.

2. **Slice 1 — Schemas, Indexes & Team Domain Service:**
   - Create `server/database/teamDocument.js`, `server/database/teamMembershipDocument.js`, `server/database/teamInviteDocument.js`, and add `teamId` to `server/database/cityStateDocument.js`.
   - Add all new indexes and TTLs in `server/db.js`.
   - Implement `server/teams.js` (team creation, role updates, member removal, invite hashing/creation/listing/revocation, race-safe atomic join + `cityState.teamId` backfill, leave with sole-leader guard, scope resolution, and ingest `teamId` resolver).
   - Update `server/privacyOps.js` and add `scripts/manageTeam.js` + `package.json` script.
   - Verify with `npm run typecheck && npm run lint`.

3. **Slice 2 — Rate Limiters & Express Routes:**
   - Add `createCityStatesLimiter` and `createTeamJoinLimiter` in `server/middleware/rateLimit.js`.
   - Wire `POST /api/reports` `teamId` stamping/clearing, `POST /api/reports/cityStates`, and the 6 `/api/teams*` routes in `server/index.js`.
   - Verify existing tests stay green (`npm run test:unit && npm run test:integration`).

4. **Slice 3 — OpenAPI `v1.2.0` Contract, Golden Fixtures, Privacy Policy Alignment & Docs:**
   - Update `contracts/openapi.yaml` to `v1.2.0` and add all 7 golden JSON fixtures under `contracts/fixtures/`.
   - Update `PRIVACY.md` (without changing `shared/policy.js`) and rebuild `server/public/privacy.html` via `npm run build:privacy`.
   - Update `README.md` and `docs/perf/PERFORMANCE_BUDGETS.md`.

5. **Slice 4 — Integration Tests, Index/Plan Tests & Perf Probe:**
   - Update `tests/integration/setupDb.js`, `tests/integration/openapi-contract.test.js`, and `tests/integration/db-indexes-and-plans.test.js`.
   - Add comprehensive `tests/integration/scenario-intel-and-teams.test.js` covering every acceptance criterion and edge case in `spec.md`.
   - Extend `scripts/perf-probe.mjs` with 500-city batch latency measurement and new collection `COLLSCAN` checks.

6. **Stage 5 — Full Verification & Independent Read-Only Audit (`Builder != Judge`):**
   - Run all verification commands below personally in the worktree (ensuring Node 24 from `.nvmrc` via `nvm use`).
   - Invoke an independent read-only `research` subagent to audit implementation against `spec.md` and every `AGENTS.md` invariant; fix any findings and re-run verification.
   - Write `docs/sdlc/scenario-intel-api/review.md` with directly observed outputs only.

7. **Stage 6 — Integrate & Synchronized Deploy (`staging` → smoke-test → `prod`):**
   - Stage explicit file paths (never `git add -A`), commit on `feat/scenario-intel-api`, rebase cleanly onto `main`, fast-forward merge into `main`, remove worktree & feature branch, push `origin main`.
   - Deploy strictly via `./deploy --vote-deploy --agent scenario-intel-api --target all --wait` (as a background command) and run live smoke checks on staging and prod.

---

## Risks & Rollback

- **Key risks & mitigations:**
  1. **Cross-alliance or post-departure data leakage:** Mitigated by server-side `requireAuth` + `worldId` + `(teamId, allianceId)` double filter on reads, explicit `teamId: null` clearing on `POST /api/reports` whenever user has no active team or `doc.allianceId !== team.allianceId`, and silent omission of unauthorized cities.
  2. **MongoDB `COLLSCAN` or slow 500-city batch read:** Mitigated by querying `{ worldId, cityId: { $in: uniqueCityIds }, ... }` on the `{ worldId: 1, cityId: 1 }` unique index, adding `{ worldId: 1, "lastReportedBy._id": 1 }` for join backfill, and enforcing `0 COLLSCAN` + P95 `<= 150 ms` in both integration tests and `perf-probe.mjs`.
  3. **Invite redemption race (`maxUses` exceeded or double-join):** Mitigated by atomic `findOneAndUpdate` `$expr` guard on `teamInvites` plus `{ worldId: 1, userId: 1 }` unique index with `E11000` rollback of `useCount`.
  4. **OpenAPI / GT Map consumer drift:** Mitigated by strict `listExpressApiOperations === listOpenApiOperations` parity and live response schema validation in `tests/integration/openapi-contract.test.js` (expand-and-contract v1.1.0 → v1.2.0; zero breaking changes to existing endpoints).
  5. **`PRIVACY.md` ↔ `privacy.html` drift:** Mitigated by running `npm run build:privacy` and verifying `tests/build/artifacts.test.js`.
- **Staging-first plan:**
  - `./deploy --vote-deploy --agent scenario-intel-api --target all --wait` enforces deploying to `grass-touchers-staging`, running automated smoke checks (plus manual verification of `/api/reports/cityStates` & `/api/teams` auth/CORS behavior), and only then promoting to production `grass-touchers`.
- **Rollback path:**
  - All new endpoints and collections are strictly additive (v1.2.0 is backwards-compatible with v1.1.0 userscript and GT Map clients).
  - Instant Cloud Run traffic rollback if needed:
    `gcloud run services update-traffic grass-touchers --to-revisions=<previous>=100 --project=grass-touchers-b9882344 --region=us-west1`
  - Source rollback: `git revert <commit>` and re-deploy via `./deploy`.

---

## Verification Commands

*(Run after sourcing `~/.nvm/nvm.sh && nvm use` so Node 24 from `.nvmrc` is active.)*

- `npm run typecheck`
- `npm run lint`
- `npm test`
- `npm run build && npm run build:obfuscated`
- `npm run test:browser`
- `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`
