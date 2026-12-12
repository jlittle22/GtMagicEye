# GrassTouchersUserscript (GT Magic Eye) — Repository Engineering Contract

Repository for **GT Magic Eye** (`https://magiceye.grasstouchers.gg`), a Tampermonkey userscript for Grepolis and its single-deployable Express + MongoDB Atlas backend.

## Architecture
- `src/` — Userscript source bundled by esbuild into `dist/grass-touchers.js` (IIFE, injected by the Tampermonkey shell `dist/grass-touchers.user.js`). Scrapes city troop counts and Agora Defense support breakdowns, gates staleness UI on the Grepolis Administrator (`curator`) advisor, and authenticates via popup/session relay.
- `shared/` — Single source of truth shared between `src/` and `server/`: Zod report schemas (`shared/payload.js`), deterministic dedup signature (`shared/reportDedup.js`), and privacy policy version & retention constants (`shared/policy.js`).
- `server/` — Express API + static hosting (`server/index.js`, `server/db.js`, `server/ingestHelpers.js`, `server/auth.js`, `server/loginSessions.js`, `server/privacyOps.js`, `server/database/`, `server/middleware/`, `server/public/`). Serves `/`, `/install`, `/login`, `/login/success`, `/privacy`, `dist/`, and `/api/*`.
- `scripts/` — Operational and verification CLIs (`createUser.js`, `privacyOps.js`, `verify-browser.mjs`, `perf-probe.mjs`).
- `build.cjs`, `build-shell.cjs`, `build-privacy.cjs`, `config.cjs` — Production/staging/dev payload bundler (with optional `--obfuscate`), Tampermonkey shell generator, and `PRIVACY.md` → `server/public/privacy.html` compiler.
- `deploy` / `deploy.sh` — Synchronized multi-agent & direct Cloud Run deployer (`grass-touchers-b9882344`, `us-west1`). Coordinates parallel agents via atomic consensus voting, kernel deploy locking, live health diagnostics, majority kick-voting, strict `staging` → smoke-test → `prod` ordering, and post-deploy live HTTP verification (see `./deploy --help` and `docs/sdlc/DEPLOY_SYNC.md`).
- `.agents/` — Vendor-agnostic home for agent skills (`.agents/skills/`), hook scripts (`.agents/hooks.json`, `.agents/scripts/`), and gitignored parallel worktrees (`.agents/worktrees/`). Tool-specific config files (`CLAUDE.md`, `.claude/`) are thin bridges pointing here — never duplicate instructions, skills, or hooks into vendor folders.

## Required Verification Commands
Ensure Node 20+ (LTS from `.nvmrc`, e.g. `nvm use`) is on `PATH` before running commands (default system node may be older).

```bash
# Full local verification (run before every commit or deploy)
npm run typecheck
npm run lint
npm test
npm run build
npm run build:obfuscated

# Real headless Chromium Grepolis harness & static page verification (Desktop + Mobile)
npm run test:browser

# Real browser + API + MongoDB performance health check
.agents/skills/perf-health/scripts/check-perf.sh --local --strict
```

## Non-Negotiable Invariants (and Why)
1. **InnoGames Premium-Feature Compliance (Fail-Closed `curator` Gate)**:
   - Any cross-town aggregation or staleness indicator (toolbar stale count, town-group dots, city-name red dot + `"Index needed!"` tooltip prefix, Defense-tab red dot) MUST stay gated behind `src/gameAdvisors.js` (`CURATOR`).
   - If `GameDataPremium`, `Game.premium_features`, `Game.premium_data`, and `.advisor.curator` are unreadable or throw, the gate **MUST return `false`** (fail closed) and cleanly remove all staleness DOM markers on lapse without a page reload.
   - `Game.premium_user === false` MUST veto expiry-based activation.
2. **GDPR & Consent Fail-Closed (`shared/policy.js`, `server/middleware/requireAuth.js`, `server/index.js`)**:
   - Every authenticated data endpoint MUST verify `consentedPolicyVersion === CURRENT_POLICY_VERSION` and `consentedAt` against MongoDB on every request (HTTP `428` on mismatch; never trust JWT claims alone for revocation).
   - `POST /api/reports` MUST load `suppressedPlayers` and strip opted-out players from `supportDetails` **and** subtract their unit counts from `supportTroops` before writing — failing closed (`500`, 0 docs written) if the suppression lookup errors.
   - `PRIVACY.md` is the single source of truth; changing `PRIVACY.md` or `shared/policy.js` requires running `npm run build:privacy` and passing the policy/retention parity test (`tests/build/`).
3. **Never Break `stripUndefined()` Partial-Upsert Semantics**:
   - MongoDB serializes explicit `undefined` as `null`. Partial projections (`cityState`, `players`) MUST continue stripping `undefined` keys (`server/ingestHelpers.js`) so missing optional fields never wipe previously recorded values.
4. **Preserve Shared Client/Server Contract (`shared/`)**:
   - `ReportPayload` (`shared/payload.js`) and `reportContentSignature` (`shared/reportDedup.js`) are the single contract between `src/` and `server/`. Never fork client vs. server payload validation or dedup logic.
5. **Protect Build Target & Obfuscation Integrity (`build.cjs`, `build-shell.cjs`, `config.cjs`)**:
   - Production builds (`npm run build` / `gcp-build`) MUST embed `https://magiceye.grasstouchers.gg` and contain zero local/WSL/RFC1918 IPs.
   - Staging builds (`DEPLOY_TARGET=staging`) MUST embed the staging URL (`grass-touchers-staging`) and zero prod API URLs.
   - Both plain and `--obfuscate` bundles MUST pass syntax, size budget (`<= 120 KB` target / `<= 180 KB` hard fail plain; `<= 250 KB` target / `<= 350 KB` hard fail obfuscated), and Chromium runtime smoke tests.
6. **Protect the Grepolis Game Tab & API Performance Budgets (`docs/perf/PERFORMANCE_BUDGETS.md`)**:
   - Never attach unthrottled heavy DOM sweeps inside broad `MutationObserver` callbacks; coalesce mutations via rAF/microtask scheduling.
   - Never leak DOM nodes, event listeners, or `setInterval` timers across city switches or dialog open/close cycles; prefix all injected DOM IDs/classes/CSS with `gt-`.
   - Keep hot MongoDB queries on `IXSCAN` (`0` `COLLSCAN`), batch dedup lookups (no N+1 loops), and keep `loginSessions` memory bounded.
   - Run `.agents/skills/perf-health/scripts/check-perf.sh --local --strict` after touching `src/ui/`, `src/gameAdvisors.js`, `src/index.js`, `server/index.js`, `server/db.js`, or `server/loginSessions.js`.
7. **Default Parallel-Agent Isolation (Git Worktrees) & Synchronized `./deploy` Protocol**:
   - Always assume sibling AI agents are concurrently editing this repo. Before editing code or running builds/tests, create an isolated git worktree + feature branch under gitignored `.agents/worktrees/`:
     ```bash
     git worktree add -b feat/<slug> .agents/worktrees/<slug> HEAD
     npm ci --prefer-offline --prefix .agents/worktrees/<slug>
     ```
   - Always stage explicit file paths (`git add <paths>`) — never `git add -A` / `git add .` in a shared working tree.
   - Never run raw `npm run deploy`, `npm run deploy:staging`, or `gcloud run deploy` (blocked by `.agents/hooks.json` / `.agents/scripts/pre-deploy-gate.sh`). Always coordinate releases through `./deploy` (`docs/sdlc/DEPLOY_SYNC.md`):
     - Register with `./deploy --intend-to-vote --agent <slug> --target <staging|prod|all> --note "<task>"` (and `--heartbeat` on long tasks).
     - Vote ready only after passing all validations & integrating cleanly onto `main`: `./deploy --vote-deploy --agent <slug> --target <staging|prod|all> --wait` (as a background command; never sleep-poll!).
     - Ship `staging` first for any schema, auth, privacy, or DOM-scraper change; `--target all` enforces `staging` → live smoke-test → `prod`.
     - Diagnose stuck/dead peers via `./deploy --status` (`HEALTH`: `DEAD_PROC`/`STALE`/`ACTIVE`) and resolve autonomously with democratic majority kick-voting (`--vote-kick` / `--vote-keep`, ties favor defender) before escalating to a human (`--drop-agent`).
8. **Always Validate Changes Personally with Hard Evidence (`Builder != Judge`)**:
   - Never declare work complete from static code review alone. Personally run `npm run verify` (`typecheck`, `lint`, `test`, `build`), `npm run build:obfuscated`, `npm run test:browser` (real Chromium Grepolis harness + Desktop `1440×900` & Mobile `390×844`/`360×800` static pages with `scrollWidth <= innerWidth` and `0` console/HTTP errors), and `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`. Report only directly observed results.

## AI-Native SDLC Workflow
For any non-trivial feature or refactor, follow the 6-stage workflow in `docs/sdlc/WORKFLOW.md` (skill: `.agents/skills/sdlc-workflow/SKILL.md`) under `docs/sdlc/<feature-slug>/`:
- **Never batch SDLC stages.** Produce **one artifact at a time** and **stop for explicit human sign-off** before advancing:
  1. **Plan (`intent.md`)** → human sign-off on problem, player/alliance value, InnoGames/GDPR constraints, non-goals.
  2. **Design (`spec.md`)** → human sign-off on UX/API flows, edge cases (`401`/`428`/curator lapse/missing DOM), MongoDB index/schema impact, perf budgets, acceptance criteria.
  3. **Build Plan (`plan.md`)** → read-only file-level blueprint, ordered slices, risks, rollback → human sign-off before editing code.
  4. **Build** → implement `plan.md` in an isolated `.agents/worktrees/<slug>` worktree in verified slices.
  5. **Verify (`review.md` + `Builder != Judge`)** → run all automated, Chromium browser, visual, privacy, and `perf-health` gates + independent read-only verifier review.
  6. **Deploy & Maintain** → coordinate via `./deploy --vote-deploy` (`staging` → smoke-test → `prod`); treat live perf or compliance regressions as triggers for the next `intent.md`.
