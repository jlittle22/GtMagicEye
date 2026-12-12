# GrassTouchersUserscript — AI-Native SDLC Workflow

Canonical development process for **GT Magic Eye** (`magiceye.grasstouchers.gg`), adapted from Anthropic's AI-Native SDLC Playbook.

## Core Rule: One Stage, One Human Gate

**Never batch SDLC planning artifacts (`intent.md`, `spec.md`, `plan.md`) in a single turn.**

Each artifact is a cheap alignment checkpoint designed to catch misunderstandings *before* committing to downstream design, file plans, or code. Always write **one artifact**, highlight key decisions/trade-offs for the user, and **stop for explicit human sign-off** before advancing to the next stage.

---

## When to Use This Workflow

| Change Scope | Required Process |
|---|---|
| **Non-trivial feature, DOM scraper/UI workflow, API/schema change, privacy update, or multi-file refactor** | Full 6-stage chain under `docs/sdlc/<feature-slug>/`. |
| **Small, well-scoped bug fix or doc tweak (1–2 files, no behavior ambiguity)** | Skip `intent`/`spec`/`plan`; still follow **Invariant #8** in `AGENTS.md` (personal hard validation: `npm run verify`, `test:browser`, and `perf-health` where relevant). |

---

## Artifact Directory Convention

Every non-trivial feature gets its own folder using the templates in `docs/sdlc/*.template.md`:

```text
docs/sdlc/<feature-slug>/
├── intent.md   # Stage 1: Problem, player/alliance value, InnoGames/GDPR constraints, non-goals
├── spec.md     # Stage 2: Exact UX/API flows, edge cases, schema/index impact, compliance, perf budgets
├── plan.md     # Stage 3: Affected files, ordered build slices, risks, rollback, verification commands
└── review.md   # Stage 5: Hard verification evidence, compliance audit & release gate
```

---

## The 6 Stages & Human Gates

### Stage 1 — Intent (`intent.md`)
- **Template:** `docs/sdlc/intent.template.md`
- **Focus:** *Who* benefits, *what* player/alliance problem is solved, *why* now, desired outcomes, InnoGames/GDPR constraints, and non-goals. **No file paths or code design yet.**
- **Human Gate 1:** Confirm problem framing, scope boundaries, and InnoGames/GDPR constraints before designing behavior.

### Stage 2 — Design Spec (`spec.md`)
- **Template:** `docs/sdlc/spec.template.md`
- **Focus:** Exact UX/API flows, edge cases (`401` concurrent login race, `428` re-consent / revocation, `curator` advisor activation & lapse, missing/changed Grepolis DOM, partial-upsert `undefined` preservation), MongoDB schema/index impact, InnoGames & GDPR compliance impact, performance budgets (`docs/perf/PERFORMANCE_BUDGETS.md`), and testable acceptance criteria.
- **Human Gate 2:** User reviews and challenges the exact behavior, compliance impact, and contracts. Do **not** draft `plan.md` or edit code until `spec.md` is approved.

### Stage 3 — Build Plan (`plan.md`)
- **Template:** `docs/sdlc/plan.template.md`
- **Focus (read-only planning):** Affected files, smallest testable ordered slices, staging-first rollout & rollback path, and exact verification commands.
- **Human Gate 3:** User signs off on the architecture and file plan before any application code is modified.

### Stage 4 — Build (Isolated Git Worktree by Default)
- **Assume parallel agents are active (`AGENTS.md` Invariant #7):** Before editing code or running builds, spin up an isolated worktree & feature branch under `.agents/worktrees/<feature-slug>`:
  ```bash
  git worktree add -b feat/<feature-slug> .agents/worktrees/<feature-slug> HEAD
  npm ci --prefer-offline --prefix .agents/worktrees/<feature-slug>
  ./deploy --intend-to-vote --agent <feature-slug> --target <staging|prod|all> --note "<task>"
  ```
- Execute `plan.md` step by step in small, verifiable slices inside your worktree.
- Keep unit, integration, and build tests green after each slice; add/update tests for all new logic or bug fixes.
- If implementation reveals a spec flaw or compliance impact, **pause and update `spec.md` with the user** rather than silently diverging.

### Stage 5 — Verify (`review.md` + Hard Validations)
- **Template:** `docs/sdlc/review.template.md`
- **Builder vs. Verifier separation:** On complex changes, run an independent read-only verifier subagent (`Builder != Judge`) to audit the diff against `spec.md` acceptance criteria and all `AGENTS.md` invariants.
- **Mandatory personal hard validations (`AGENTS.md` Invariant #8):**
  1. **Static checks, tests & builds:** `npm run typecheck`, `npm run lint`, `npm test` (unit + MongoDB/Express integration + build/policy parity + `deploy-sync.py` tests), `npm run build`, and `npm run build:obfuscated`.
  2. **Real Chromium Grepolis harness & static UI (Desktop + Mobile):** `npm run test:browser` — verifies plain + obfuscated `dist/grass-touchers.js` against the mock Grepolis DOM harness (auth popup → consent → index → `204`, `curator` active/lapsed teardown) AND loads `/`, `/install`, `/login`, `/login/success`, `/privacy` on Desktop (`1440×900`) and Mobile (`390×844`, `360×800`) confirming `scrollWidth <= innerWidth`, autofill attributes on `/login`, and `0` console/runtime/HTTP `>= 400` errors. Visually inspect screenshots when UI/layout changed.
  3. **Performance & DB plans:** Run `.agents/skills/perf-health/scripts/check-perf.sh --local --strict` and verify all budgets in `docs/perf/PERFORMANCE_BUDGETS.md` pass without regressions vs. `docs/perf/baseline.json`.
  4. **InnoGames & GDPR compliance audit:** Verify fail-closed `curator` gate, MongoDB-backed `428` consent revocation, fail-closed `500` GDPR Art. 21 suppression, and `PRIVACY.md` ↔ `server/public/privacy.html` ↔ `shared/policy.js` parity.
- Record only directly observed results in `review.md`.

### Stage 6 — Integrate, Deploy & Maintain
- Always stage explicit file paths (`git add <paths>`) — never `git add -A` in a shared working tree.
- Before merging into `main`, inspect `git status --short` in the root checkout: if another agent has uncommitted overlapping changes, push `feat/<feature-slug>` cleanly and hand off rather than clobbering their tree. Once `main` is clean, rebase onto `main` inside the worktree, re-run verification, fast-forward merge (`git merge --ff-only`), remove the worktree (`git worktree remove`), delete the merged branch, and push.
- Coordinate Cloud Run releases through the synchronized deploy barrier (`docs/sdlc/DEPLOY_SYNC.md`, `./deploy --help`):
  - Vote ready after clean integration (`./deploy --vote-deploy --agent <feature-slug> --target <staging|prod|all> --wait` as a background command).
  - Ship `staging` first for any schema, auth, privacy, or DOM-scraper change; `--target all` enforces strict **`staging` → live smoke-test → `prod`** ordering.
  - If peers are not voting, **root-cause autonomously** via `./deploy --status` (`HEALTH`, `PROC`, `IDLE`, `DIRTY`, `BRANCH`) and use democratic majority kick-voting (`--vote-kick` / `--vote-keep`, ties favor defender) before escalating an `N=2` dead-peer tie to a human (`--drop-agent`).
  - Solo deploys when cohort is empty work via `./deploy [staging|prod|all]`.
- Confirm post-deploy live smoke checks pass on the target Cloud Run URL (`/api/policy/status`, `/grass-touchers.js`, `/grass-touchers.user.js`, `/privacy`).
- Treat live perf, error, or compliance regressions as triggers for the next `intent.md`.
