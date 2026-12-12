# GrassTouchersUserscript — Multi-Agent Synchronized Deploy & Autonomous Resolution Guide

Canonical reference for `./deploy` and `./deploy.sh` (backed by `.agents/scripts/deploy-sync.py`).
Run `./deploy --help` at any time for an instant CLI cheat sheet.

---

## 1. Why This Exists

Multiple AI agents frequently develop features in parallel across isolated git worktrees (`.agents/worktrees/*`). Without synchronization, finishing agents either ship a sibling's half-finished code, race concurrent Cloud Run builds, bypass staging smoke checks before prod, or stall waiting for a human to coordinate.

Raw `npm run deploy`, `npm run deploy:staging`, and `gcloud run deploy` invocations are **blocked by `.agents/hooks.json` / `.agents/scripts/pre-deploy-gate.sh`**.

`./deploy` (and `./deploy.sh`) solves this with a **shared atomic consensus barrier + kernel deploy lock** stored under `<git-common-dir>/gtme-deploy-sync/`:
- Automatically shared across the root checkout and every `.agents/worktrees/*` worktree.
- Untracked by Git (never pollutes `git status`).
- Zero external dependencies (Python 3 stdlib + kernel `flock` + Linux `inotify`).

---

## 2. Standard Agent Lifecycle

Pick a stable, descriptive slug for `--agent <id>` matching your feature (e.g., `batch-dedup`, `curator-gate-fix`), or export `GTME_AGENT_ID=<id>`.

### Step 1 — Register when starting work
```bash
./deploy --intend-to-vote --agent <id> --target <staging|prod|all> --note "<short task summary>"
```
- Registers you in the active cohort (`voted: false`) so peers cannot deploy underneath your in-flight changes.
- Captures your host process (`ownerPid` / `ownerProc`), worktree path (`cwd`), and git `branch` for peer diagnostics.
- If a deploy is currently locked (`exit 4`), either wait with `--wait` (run as a background command!) or run `./deploy --wait-for unlock` first.

### Step 2 — Send heartbeats on long tasks (recommended)
```bash
./deploy --heartbeat --agent <id> --note "Running Chromium Grepolis harness"
```
- Refreshes your `updatedAt` timestamp and process metadata without altering your deploy vote, signaling to peers that you are actively working (not `STALE`).

### Step 3 — Vote ready after passing ALL Stage 5 validations
Once your changes are verified (`npm run verify`, `npm run build:obfuscated`, `npm run test:browser`, `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`) and integrated cleanly onto `main`:
```bash
# Immediate return (default): records your vote OR triggers atomic deploy if you are the last voter
./deploy --vote-deploy --agent <id> --target <staging|prod|all>

# Recommended when waiting on peers: run as a BACKGROUND command with --wait!
./deploy --vote-deploy --agent <id> --target <staging|prod|all> --wait
```
- **When 100% of registered agents have voted ready**, the final voter's process **atomically locks `deploy.lock`**, runs all verification gates (`npm run typecheck`, `npm run lint`, `npm test`, `npm run build`), deploys the **union of all requested targets** strictly in **`staging` → live smoke-test → `prod`** order, and resets the cohort to empty (`idle`).
- **Post-deploy live smoke check (automatic for every target):**
  1. `GET <service-url>/api/policy/status` → HTTP `200` JSON with `currentVersion` matching `shared/policy.js`.
  2. `GET <service-url>/grass-touchers.js` → HTTP `200`, non-empty, contains `<service-url>` and zero local/WSL/RFC1918 IPs.
  3. `GET <service-url>/grass-touchers.user.js` → HTTP `200`, `@version` matches `package.json`.
  4. `GET <service-url>/privacy` → HTTP `200` HTML.
  If `staging` smoke-test fails during `--target all`, the deploy aborts **before** touching `prod` (exit `2`, cohort preserved with votes reset).
- **On deploy failure (`exit 2`):** The lock releases, `epoch` increments, and the **registered cohort is preserved with all votes reset to `false`** (with error details in `--status` and `<git-common-dir>/gtme-deploy-sync/deploy.log`) so no agent mistakenly assumes code shipped.

### Step 4 — Need to keep editing, or aborting?
- **Retract your ready vote while STAYING in the cohort** (keeps peers from deploying while you fix something):
  ```bash
  ./deploy --vote-clear --agent <id>
  ```
- **Withdraw from the cohort completely** (if your task is paused, aborted, or shouldn't ship in this batch):
  ```bash
  ./deploy --remove-intend-to-vote --agent <id>
  ```
  > If removing yourself leaves a non-empty cohort where 100% of remaining peers have already voted ready, this **atomically triggers their deploy** so waiting peers never deadlock (pass `--no-deploy` to suppress auto-deploy).

---

## 3. Zero-Polling Waiting & Harness Wakeup Idiom

**NEVER poll `./deploy --status` in a shell `sleep` loop or burn LLM turns checking status repeatedly.**

When blocked by an active deploy lock (`exit 4`) or waiting for peers to finish:
- **Antigravity agents:** Run one of the blocking commands below via `run_command` with `WaitMsBeforeAsync: 500` (do NOT poll!), then end your turn — the harness wakes you automatically the instant the process exits:
  ```bash
  ./deploy --wait-for unlock                 # Wakes immediately when deploy.lock releases (0% CPU)
  ./deploy --wait-for deploy                 # Wakes when the current cohort's deploy completes (0% CPU)
  ./deploy --intend-to-vote --agent <id> --wait   # Waits for unlock, then registers cleanly
  ./deploy --vote-deploy --agent <id> --wait      # Votes, then wakes when unanimous deploy finishes
  ```
- Pass `--timeout <seconds>` if you want a bounded wait (exits `5` on timeout so you can inspect `--status` and root-cause slow peers!).

---

## 4. Autonomous Stuck-Agent Root Cause & Majority Kick-Voting

**Agents are expected to diagnose and resolve stuck, crashed, or abandoned peers autonomously before escalating to a human.**

### 4.1 Inspect Live Diagnostics (`--status` / `--status --json`)
Run `./deploy --status` (or `--status --json` for structured parsing) to inspect `HEALTH` (`DEAD_PROC` / `STALE` / `ACTIVE`), host `PROC` liveness, `IDLE`, `DIRTY`, and `BRANCH`.

### 4.2 Root-Cause Decision Guide for Agents

| `HEALTH` / Signal | Meaning | Autonomous Action |
|---|---|---|
| **`DEAD_PROC`** (`PROC: ... (DEAD)` or missing worktree) | Host agent process exited / crashed without cleaning up | **Safe to kick immediately.** Propose or join `--vote-kick <target> --agent <me> --reason "Owner PID <pid> is dead"`. |
| **`STALE`** (`IDLE >= 45m`, configurable via `GTME_DEPLOY_STALE_MINUTES`) | No registration, heartbeat, or vote activity for 45+ minutes | Inspect their worktree (`cwd` / `branch` / `dirtyFiles`) and open kick proposals. If clearly wedged, propose/join `--vote-kick` with concrete evidence in `--reason`. |
| **`ACTIVE`** (`PROC: ... (UP)` and recent activity) | Peer is actively running | Wait cleanly (`--wait-for deploy --timeout 600`). Do **not** kick an actively progressing peer unless concrete evidence shows a wedged loop. |
| **Someone proposed kicking YOU while you are working** | Peer suspected you were stuck | Immediately defend yourself with `./deploy --vote-keep <your-id> --agent <your-id> --reason "Running perf-health; ~2m left"` (refreshes your liveness and records your defense!). |

### 4.3 Democratic Majority Kick-Vote Protocol
- **Propose or vote YES to kick a stuck/dead peer:**
  ```bash
  ./deploy --vote-kick <target-id> --agent <my-id> --reason "Owner PID 39011 dead; idle 52m"
  ```
- **Oppose a kick / defend yourself:**
  ```bash
  ./deploy --vote-keep <target-id> --agent <my-id> --reason "Actively building"
  ```
- **Retract your kick/keep vote:**
  ```bash
  ./deploy --vote-kick-clear <target-id> --agent <my-id>
  ```
- **Strict Majority Rule (`votesFor > N / 2`, ties break in defender's favor):** `N = 2` requires `2` (1–1 tie keeps defender; ask human `--drop-agent <id>`), `N = 3` requires `2`, `N = 4` requires `3`, `N = 5` requires `3`.

---

## 5. Exit Codes & Machine-Readable Output (`--json`)

| Exit Code | Code | Meaning |
|---|---|---|
| `0` | `OK` / `DEPLOYED` | Succeeded (registered, heartbeat, voted, cleared, removed, kick recorded/executed, wait met, or deploy succeeded) |
| `1` | `USAGE_ERROR` | Invalid flags, missing/invalid `--agent`, unregistered agent, self-kick attempt, or corrupted state |
| `2` | `DEPLOY_FAILED` | Verification gate, Cloud Run deploy, or post-deploy live smoke check failed (lock released, cohort preserved with votes reset) |
| `3` | `COHORT_ACTIVE` | Legacy direct `./deploy [staging\|prod\|all]` refused because `>= 1` agents are registered (use `--vote-deploy` or `--force`) |
| `4` | `LOCKED` | Active deploy holds `deploy.lock` — wait via `--wait` or `--wait-for unlock` |
| `5` | `TIMEOUT` | `--wait` or `--wait-for` exceeded `--timeout <sec>` |

---

## 6. Crash Recovery, Rollback & Human Operator Overrides

- **Crashed deployer (`SIGKILL` / OOM / reboot mid-deploy):** Because `deploy.lock` is a kernel `flock`, the OS releases it automatically on process death. The next command detects `phase == "deploying"` with a free lock, auto-heals state (`lastDeploy.status = "crashed"`, cohort preserved with votes reset, `epoch += 1`), and unblocks immediately.
- **Instant Cloud Run rollback:**
  ```bash
  gcloud run services update-traffic grass-touchers \
    --to-revisions=<previous-revision>=100 \
    --project=grass-touchers-b9882344 --region=us-west1
  ```
- **Operator commands:**
  - `./deploy --drop-agent <id> [--no-deploy]` — Immediately remove a crashed/abandoned agent.
  - `./deploy --force-reset` — Clear the entire cohort, wipe open kick proposals, recover a corrupted `state.json`, increment `epoch`, and wake waiting agents.
  - `./deploy [staging|prod|all] --force` — Direct human deploy bypassing active cohort check (preserves registered agents; still acquires `deploy.lock` and enforces verification gates + live smoke checks).
- **Environment overrides:**
  - `GTME_AGENT_ID` — Default `--agent` slug.
  - `GTME_DEPLOY_STALE_MINUTES` — Idle threshold for `STALE` health flag (default `45`).
  - `GTME_DEPLOY_SYNC_DIR` — Override state directory (primarily for automated tests).
