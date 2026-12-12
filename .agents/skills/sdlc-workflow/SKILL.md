---
name: sdlc-workflow
description: Guides AI agents through GrassTouchersUserscript's staged Anthropic AI-Native SDLC workflow (intent.md -> spec.md -> plan.md -> Build -> review.md -> Deploy) with mandatory human sign-off gates and InnoGames/GDPR compliance verification. Activate whenever starting a non-trivial feature, DOM scraper/UI change, API/schema change, privacy update, or multi-file refactor.
---

# SDLC Workflow — Staged Human-Gated Delivery

Read [`docs/sdlc/WORKFLOW.md`](../../../docs/sdlc/WORKFLOW.md) for the full institutional playbook and [`AGENTS.md`](../../../AGENTS.md) for non-negotiable repository invariants.

## Mandatory Execution Rules

1. **Never batch stages.** Produce **one artifact at a time** under `docs/sdlc/<feature-slug>/` and **stop for explicit human approval** before creating the next artifact or editing code:
   - Write `intent.md` (from `docs/sdlc/intent.template.md`) → workshop open questions & InnoGames/GDPR boundaries → **STOP & get human sign-off**.
   - Write `spec.md` (from `docs/sdlc/spec.template.md`) → cover UX/API flows, edge cases (`401`/`428`/curator lapse/DOM missing), MongoDB index impact, perf budgets, and the `InnoGames & GDPR Compliance Impact` checklist → **STOP & get human sign-off**.
   - Write `plan.md` (from `docs/sdlc/plan.template.md`, read-only) → highlight affected files, ordered slices, staging-first rollout, and rollback path → **STOP & get human sign-off**.
2. **InnoGames & GDPR Compliance Gate (Mandatory before Build and before Deploy):**
   - Confirm any cross-town aggregation or staleness UI remains strictly gated fail-closed behind `src/gameAdvisors.js` (`CURATOR`).
   - Confirm every authenticated data endpoint re-verifies `consentedPolicyVersion === CURRENT_POLICY_VERSION` against MongoDB (`428` on mismatch).
   - Confirm `POST /api/reports` strips `suppressedPlayers` (and subtracts unit counts from `supportTroops`) fail-closed (`500` on lookup error).
   - If collected fields, retention windows, or visibility change: update `PRIVACY.md`, bump `CURRENT_POLICY_VERSION` in `shared/policy.js` when material, and run `npm run build:privacy`.
3. **Isolate builds in a Git worktree by default (`AGENTS.md` Invariant #7):** Assume other agents are working concurrently. Before Stage 4 (Build), create `.agents/worktrees/<feature-slug>` on `feat/<feature-slug>` (`git worktree add -b feat/<feature-slug> .agents/worktrees/<feature-slug> HEAD && npm ci --prefer-offline --prefix .agents/worktrees/<feature-slug>`), and register via `./deploy --intend-to-vote --agent <feature-slug> --target <staging|prod|all> --note "<task>"`. Never use `git add -A` in a shared checkout.
4. **Build in verifiable slices:** Execute `plan.md` in order inside the worktree, keeping tests green after each slice. Pause and consult the user if a spec assumption breaks.
5. **Verify personally with hard evidence (`review.md` + `Builder != Judge`):**
   - Never rely on static code review alone.
   - Run `npm run verify` (`typecheck`, `lint`, `test`, `build`) and `npm run build:obfuscated`.
   - Run `npm run test:browser` (headless Chromium Grepolis harness with both plain and obfuscated bundles + Desktop `1440×900` and Mobile `390×844`/`360×800` static page checks, `scrollWidth <= innerWidth`, `0` console/HTTP errors).
   - Run `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`.
   - On complex changes, run an independent read-only verifier subagent (`Builder != Judge`) against `spec.md` acceptance criteria and `AGENTS.md` invariants.
   - Write `docs/sdlc/<feature-slug>/review.md` with directly observed results only.
6. **Deploy safely via `./deploy`:** Integrate cleanly onto `main`, then vote ready via `./deploy --vote-deploy --agent <feature-slug> --target <staging|prod|all> --wait`. Ship `staging` first for any schema/auth/privacy/DOM-scraper change, confirm live smoke-test passes, then promote to `prod`.
