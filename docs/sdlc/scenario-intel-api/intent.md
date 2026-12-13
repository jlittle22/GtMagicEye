# Intent: Role-Scoped Batch City Intel API for GT Map Scenario Analysis

## Problem & Player Value
- **Who benefits:**
  - **Individual Grepolis players** using GT Map Scenario Analysis who want to answer *"How many of my own launchable troops (Biremes, Light Ships, Flyers, Colony Ships, snipes) can reach a target within a Timing Circle?"* without manually opening dozens of cities one by one.
  - **Alliance / team leaders** coordinating defensive stacks or offensive operations in GT Map who need an accurate, up-to-date aggregate view of launchable native troops and stationed support across their consenting same-alliance team members' cities within a Timing Circle.
  - **Every player (including non-users)** who relies on strict privacy boundaries guaranteeing that troop intel is never exposed across alliances, never made public, and never enumerable by enemies.
- **What is broken or missing today:**
  - Magic Eye's current read API only supports looking up **one city at a time**, returns **native troops only** (omitting aggregate support troops), and only returns the caller's own reports.
  - GT Map's Timing Circle and Scenario Analysis views routinely span **20 to 500+ towns** (and occasionally **1,000–5,000+ towns** on wide Colony Ship circles), making single-city polling unacceptably slow and chatty.
  - There is currently no concept of same-alliance teams or designated alliance/team leaders, so an alliance leader using GT Map cannot view troop intel from consenting teammates—while regular members must remain strictly restricted to seeing only their own troops.
- **Why this matters now:**
  - GT Map's Scenario Analysis foundation and Magic Eye sign-in/refresh-token plumbing are ready to consume live troop intel; a clean, role-scoped batch city-intel API is the direct blocker to turning Scenario Analysis from a geometry/travel-time tool into an actionable troop-planning tool.
  - Designing the authorization boundary right now—before exposing multi-city reads—ensures role-based visibility (own-only vs. same-alliance team leader) is built fail-closed from day one rather than bolted on later.

## Desired Outcome
- **Fast, sparse batch troop intel for GT Map:** GT Map can fetch chunked troop intel (`native` troops, aggregate `support` troops, and in-game observation freshness timestamp) for large Timing Circles smoothly within strict latency and payload budgets, cleanly distinguishing **unindexed/unauthorized** cities from **indexed-empty (0 troop)** cities.
- **Strict, fail-closed role-based visibility:**
  - **Standard users** see **only** cities they personally indexed.
  - **Designated alliance/team leaders** see their own cities **plus** cities indexed by members who have explicitly joined the leader's **same-alliance, same-world** team—and lose access immediately if a member leaves, is removed, or changes alliances.
  - **Zero cross-alliance leakage or enumeration:** Unauthorized cities are completely indistinguishable from unindexed cities in API responses, preventing enemies or non-leaders from probing who uses GT Magic Eye or when cities were last indexed.
- **Contract-first integration with GT Map:** The new read capability is published cleanly in Magic Eye's canonical OpenAPI contract so GT Map can sync wire types and plug in a live Scenario intel provider without coupling codebases.

## Constraints & Non-Goals
- **Must preserve (Repository Invariants, InnoGames & GDPR Compliance):**
  - **InnoGames cross-alliance prohibition (hard boundary):** Report data must **never** be visible to other alliances (including pact/coalition alliances) and must **never** be made public. Every team and leader scope must be strictly bound to a single Grepolis alliance on a single world.
  - **InnoGames advance-notice commitment & GDPR re-consent gate:** Launching leader/team cross-user visibility changes **who can access collected data**. Per our published privacy policy and written commitment to InnoGames, enabling leader access in production requires:
    1. Advance notification to **InnoGames** before leader/team access goes live;
    2. At least **14 days' advance notice to users** and an update to the privacy policy; and
    3. **Explicit opt-in team membership** (and renewed consent where required) before a member's reports become visible to team leaders—with immediate revocation when leaving or being removed from a team.
  - **Fail-closed authentication, ban & consent enforcement:** Every batch intel request must validate live account ban status (`403`), current privacy policy consent version (`428`), and token expiration (`401`) against the database—never trusting token claims alone.
  - **GDPR Art. 21 non-user suppression & data minimization:** Opted-out supporting players remain stripped fail-closed before storage (and subtracted from aggregate support totals), and Phase 1 batch intel should minimize personal data exposure (no third-party supporting-player identities unless strictly justified and authorized).
  - **InnoGames premium-feature compliance:** Fail-closed Administrator (`curator`) advisor gating inside the Grepolis userscript remains completely untouched; zero InnoGames credentials/cookies are accessed and zero automated crawling is introduced.
  - **Performance, security & abuse budgets:** Bounded batch sizes, per-user rate limiting, `AbortSignal`-safe read-only idempotency, compressed/sparse responses meeting GT Map latency needs (`p95 <= 300 ms` for a 500-city batch), zero full collection scans (`COLLSCAN`), and zero regression across userscript bundle/DOM/memory budgets.
- **Explicitly out of scope (Non-Goals):**
  - **Phase 2 shareable Scenario snapshot links** (creating/fetching persistent server-side Scenario artifacts with share ACLs — explicitly deferred to a separate future SDLC loop).
  - **Cross-alliance / coalition sharing** (sharing troop intel between different alliances is prohibited by our privacy policy and InnoGames requirements).
  - **New Grepolis data scraping or userscript UI changes** (no new scraped fields like wall level, god, or troops outside, and no changes to the Grepolis in-game advisor-gated staleness UI).
  - **Self-service account registration** or full web-based alliance administration dashboards (unless explicitly requested as a separate follow-up).
  - **Historical report timeline / audit browsing** (this API serves current city state for Scenario Analysis, not historical report logs).

## Gate 1 Sign-Off Decisions (Approved)
1. **Build & rollout scope:** Build and enable **both** the batch city-intel read API and per-world same-alliance team/leader authorization + invite codes together now (pre-launch / solo user testing; InnoGames & external-user advance notice deferred until before onboarding real external players).
2. **Team & leader provisioning:** Teams and roles are strictly **scoped per world** (`worldId` + `allianceId`). Admin CLI creates teams and designates initial leaders; active team leaders can **create and revoke invite codes** via API so teammates can explicitly join. Affiliate / cross-alliance sharing is explicitly **out of scope / deferred** for this loop.
3. **Leaving / removal semantics:** Leaving or being removed from a team immediately revokes the player's own team/leader access and stops future reports from being shared with that team, while **team leaders retain access to intel snapshots submitted while the player was on the team** (subject to normal 90-day TTL, world-close purge, re-indexing outside the team, and GDPR Art. 17 erasure).
4. **Support details in Phase 1:** Completely **ignore / omit `supportDetails`** in the Phase 1 batch API (return native `troops`, aggregate `supportTroops`, and `observedAt` only).
5. **Effective scope indicator:** Include the caller's effective read scope (`"own_only"` vs. `"team_leader"`) in the batch intel response so GT Map can accurately display what scope the user is viewing.
