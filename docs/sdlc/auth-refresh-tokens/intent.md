# Intent: Persistent Sessions via Refresh Tokens

## Problem & Player Value
- **Who benefits:**
  - Active Grepolis players using GT Magic Eye daily across multi-month worlds who currently get interrupted every week to re-authenticate.
  - Alliance leaders and defense coordinators who depend on players keeping city troop counts fresh without auth friction causing players to dismiss or ignore login prompts mid-session.
  - Service operators who need immediate server-side session revocation when an account is banned, deleted, or compromised, without forcing short-lived logins on legitimate users.
- **What is broken or missing today:**
  - Authentication relies on a single bearer token that expires unconditionally after 7 days with no silent renewal path.
  - Even players who index cities every single day are kicked out to the cross-origin popup login flow once a week (and again whenever token claims change), interrupting active gameplay.
  - Simply extending a single stateless token's lifetime to months or forever is not a good trade-off: it weakens stolen-token containment and leaves no clean server-side session lifecycle for explicit logout, rotation, or reuse detection.
- **Why this matters now:**
  - Grepolis worlds run for 6–12 months and players check cities continuously; weekly popup re-logins create steady friction and increase the chance that cities go stale when players close the login prompt instead of stopping mid-operation to sign back in.
  - Refresh tokens solve the UX problem cleanly while actually *improving* security posture: short-lived access tokens limit exposure while rotatable, server-backed refresh tokens keep active players signed in seamlessly until they log out, go inactive past a bounded window, or have access revoked.

## Desired Outcome
- **Eliminate recurring weekly logins for active players:** An actively playing user logs in once per Grepolis world and stays silently authenticated across sessions without seeing the login popup again during normal active play.
- **Preserve instant revocation and improve token hygiene:** Short-lived access tokens renew silently in the background; banning an account, deleting an account, logging out, or detecting refresh-token reuse invalidates future refreshes immediately on the server.
- **Zero compliance or performance regression:** Silent token renewal adds no noticeable UI lag or background churn in the Grepolis game tab, generates zero console/runtime errors, and preserves all InnoGames and GDPR guarantees.

## Constraints & Non-Goals
- **Must preserve:**
  - **InnoGames non-affiliation, zero InnoGames credential/cookie access, and no automated crawling:** Refresh tokens belong solely to GT Magic Eye's own account system, use no browser cookies (consistent with our published privacy policy), never touch InnoGames credentials or session state, and trigger zero automated gameplay or crawling.
  - **Fail-closed `curator` (Administrator) advisor gating:** Cross-town aggregation and staleness indicators remain strictly gated behind active Administrator status.
  - **Fail-closed GDPR consent & ban enforcement:** Refreshing a token must never bypass database-backed verification of account ban status, deletion, or current privacy-policy consent (`428` when consent is missing, withdrawn, or outdated).
  - **GDPR data minimization, bounded retention & DSAR completeness:** Any server-side refresh-session records must store hashed tokens only (never plaintext), carry a concrete automatic expiration window (never retained indefinitely, and strictly bounded well within the 12-month inactive-account window), and be fully covered by user deletion, DSAR export, inactivity purge, and emergency/InnoGames full-wipe workflows.
  - **Privacy policy transparency:** The privacy policy must accurately disclose refresh-session records and their exact retention window (without collecting new game data or changing report visibility).
  - **GDPR Art. 21 non-user suppression, partial-upsert integrity, build-target isolation, and Grepolis tab / API performance budgets:** All existing correctness, bundle size, zero-full-table-scan database plan, and bounded-memory budgets must continue to pass.
- **Explicitly out of scope (Non-Goals):**
  - Cross-world single sign-on across different Grepolis world subdomains using third-party cookies (our privacy policy commits to zero cookies; each Grepolis world origin continues to sign in independently once).
  - Self-service account registration, password reset, email verification, multi-factor authentication, or third-party OAuth/SSO logins.
  - A web dashboard UI for viewing or managing active devices/sessions.
  - Any changes to what Grepolis game data is collected or who can access reports (including the planned "teams" feature).

## Gate 1 Sign-Off Decisions (Approved)
1. **Session lifetime policy:** Sliding inactivity window (extending automatically while active, **90 days** since last use) with a **365-day** absolute session ceiling, paired with a short-lived access token (**1 hour**).
2. **Concurrent sessions across worlds & devices:** Allowed (multiple concurrent active sessions per account, capped per user to bound DB growth).
3. **Explicit Logout action:** Explicitly **out of scope** for this feature.
4. **Existing logged-in users on rollout:** **No** silent upgrade of legacy 7-day tokens; currently logged-in users simply sign in one last time when their existing token expires.
5. **Privacy policy & InnoGames communication:** **Do not change** `PRIVACY.md`, `server/public/privacy.html`, or `CURRENT_POLICY_VERSION`. Keep refresh sessions strictly compatible with existing policy commitments (zero cookies, hashed tokens only, automatic expiration within the existing 12-month account retention window, and full cleanup on account deletion/wipe).
