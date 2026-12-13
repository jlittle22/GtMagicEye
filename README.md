# GT Magic Eye

A Tampermonkey userscript for [Grepolis](https://www.grepolis.com) that indexes troop counts as
you browse your cities, and a backend that aggregates those reports into shared, near-real-time
intel for a team. Branded as **Grass Touchers**, hosted at `magiceye.grasstouchers.gg`.

- **Userscript** (`src/`) — runs on `*.grepolis.com/game/*`, scrapes the currently-open city's
  troop counts (and support garrisons) from the DOM/`window.Game`, and submits them to the API.
- **API + static hosting** (`server/`) — a single Express service that ingests reports and serves
  the landing page, install page, login page, userscript files, and privacy policy.

See [`PRIVACY.md`](./PRIVACY.md) for what data is collected and why.

## Contents

- [Architecture](#architecture)
- [Data flow: submitting a report](#data-flow-submitting-a-report)
- [Data model](#data-model)
- [Auth](#auth)
- [Repo layout](#repo-layout)
- [Advisor-gated features](#advisor-gated-features)
- [Installing the userscript (end users)](#installing-the-userscript-end-users)
- [Local development](#local-development)
- [Building & deploying](#building--deploying)
- [API reference](#api-reference)
- [Configuration reference](#configuration-reference)

## Architecture

Everything server-side is **one deployable** — a single Cloud Run service, deployed straight from
source (no Dockerfile; Google's buildpacks detect Node and run `gcp-build`). The userscript is a
separate artifact entirely: a small installable "shell" that Tampermonkey runs, which in turn
injects the real bundled payload pulled from the server  as a `<script>` tag on the Grepolis page.

```mermaid
flowchart LR
    subgraph browser["Grepolis game page (browser)"]
        US["Tampermonkey userscript<br/>(dist/grass-touchers.js,<br/>bundled from src/)"]
    end

    subgraph cloudrun["Cloud Run service: magiceye.grasstouchers.gg"]
        EX["Express<br/>(server/index.js)<br/>routes, static files, /api/*"]
    end

    DB[("MongoDB Atlas")]

    US -->|"POST /api/reports<br/>GET /api/reports/last"| EX
    EX --> DB
```

## Data flow: submitting a report

```mermaid
sequenceDiagram
    participant U as Userscript
    participant S as Express API
    participant M as MongoDB

    U->>S: POST /api/reports (JWT, one or more CityReports)
    S->>M: find recent reports for this city (dedupe window: 60s)
    alt content unchanged since last report
        Note over S: skip insert, still refresh cityState/players
    else new or changed
        S->>M: insertMany reports (immutable log)
    end
    S->>M: upsert cityState { worldId, cityId }
    S->>M: upsert players { worldId, playerId }
    S-->>U: 204 No Content
```

`reports` is an **append-only log** — every observation is immutable and automatically expires
after 90 days via a MongoDB TTL index (and is purged within 30 days of a world closing). `cityState`
and `players` are **upserted "current state" projections** derived from it (also carrying a 90-day
inactivity TTL safety cap), so a query can ask "what does this city look like right now" without
replaying history. Both projection writes are best-effort (logged, not fatal) since the report itself
is already durably persisted by the time they run. Non-user players who object under GDPR Art. 21 are
recorded in `suppressedPlayers` and automatically stripped from `supportDetails` on ingest.

## Data model

MongoDB has no foreign keys, so the four collections below are linked only by convention — a
shared field value (`worldId`/`cityId`/`playerId`), not an enforced constraint. Referential
integrity here comes from: consistent natural keys across collections, Zod schema validation
(`server/database/*.js`) immediately before every write, and unique indexes (`server/db.js`)
standing in for "one row per identity."

```mermaid
erDiagram
    USERS ||--o{ REPORTS : "submittedBy (snapshotted, not live)"
    REPORTS }o--|| CITYSTATE : "upserts, keyed on worldId+cityId"
    REPORTS }o--|| PLAYERS : "upserts, keyed on worldId+playerId"

    USERS {
        ObjectId _id
        string username
        string passwordHash
        date approvedAt
        date bannedSince
    }
    REPORTS {
        ObjectId _id
        string worldId
        int cityId
        int playerId
        object troops
        date observedAt
        date insertedAt
        object submittedBy
    }
    CITYSTATE {
        string worldId
        int cityId
        int playerId
        int allianceId
        object troops
        date lastReportedAt
        ObjectId lastReportId
    }
    PLAYERS {
        string worldId
        int playerId
        string playerName
        string submittedById
        date lastReportedAt
    }
```

- **`users`** — site accounts. Created via `npm run create-user` (no self-serve signup yet).
- **`reports`** — immutable history, one document per submitted `CityReport`. `submittedBy` is a
  snapshot of the JWT payload at insert time, not a live reference to `users`.
- **`cityState`** — one document per `{worldId, cityId}`, always reflecting the most recent report
  for that city (handles conquest, renames, alliance changes — a city's identity is the id, not
  whoever currently owns it).
- **`players`** — one document per `{worldId, playerId}`, keyed on the real Grepolis player id
  (`Game.player_id`, stable across in-game renames). `submittedById` is an optional back-reference
  to a `users` account, for the subset of players who are also tool users.
- **`suppressedPlayers`** — minimal `{worldId, playerId, suppressedAt}` opt-out list for non-user
  players who exercised their right to object (GDPR Art. 21); stripped from `supportDetails` on
  ingest and wiped when the world closes.
- **`refreshTokens`** — hashed persistent login sessions (SHA-256 `tokenHash`, never plaintext),
  with a 90-day sliding inactivity TTL clamped to a 365-day ceiling from login, rotation + reuse
  detection, and a 20-session per-user cap.
- **`teams`**, **`teamMemberships`**, **`teamInvites`** — per-world, single-alliance team records
  (1 team per `{worldId, allianceId}`, max 1 team per `{worldId, userId}`), active member/leader
  roles, and SHA-256 hashed leader-created invite codes (with automatic MongoDB TTL expiration).
  Managed via `npm run manage-team` (admin CLI) and `/api/teams*` endpoints.

## Auth

The userscript authenticates with a short-lived `1h` access JWT (`server/auth.js`, verified on every
request against live MongoDB account/consent state by `server/middleware/requireAuth.js`) paired with
a rotatable opaque refresh token (`90d` sliding inactivity window, `365d` max ceiling, up to `20`
concurrent sessions per user). Because it runs on `grepolis.com` — a different origin from the API —
initial sign-in uses a popup + relay tab, and subsequent hourly renewals happen silently via
`POST /api/auth/refresh` (serialized across tabs on the same origin with Web Locks).

```mermaid
sequenceDiagram
    participant U as Userscript tab (grepolis.com)
    participant L as /login popup tab
    participant S as Express API

    U->>U: generate a random sessionId
    U->>L: window.open("/login?session=...")
    L->>S: POST /api/auth/login (username/password)
    S-->>L: { token, refreshToken }
    L->>S: POST /api/auth/session/:sessionId { token, refreshToken }
    U->>S: GET /api/auth/session/:sessionId (polls every 1.5s)
    S-->>U: { token, refreshToken }
    U->>U: store token + refreshToken in localStorage (grepolis.com origin)
    Note over U,S: Before 1h access JWT expires (<= 60s skew)
    U->>S: POST /api/auth/refresh { refreshToken }
    S-->>U: { token, refreshToken } (rotated)
```

`server/loginSessions.js` is what bridges the popup and the polling tab: an in-memory,
single-use, 5-minute-TTL map, since `postMessage`/`window.opener` can't be relied on across the
popup boundary (COOP silently nulls `window.opener` even for a real user-clicked link).

## Repo layout

```
.
├── src/                   Userscript source, bundled by esbuild into dist/grass-touchers.js
│   ├── index.js             Entry point: scraping, auth, report submission
│   ├── auth.js               Token storage + login popup/poll flow
│   ├── featureFlags.js
│   ├── gameAdvisors.js       Reads the game client for whether a premium advisor is active
│   └── ui/                   Settings menu, town/stale indicators, login prompt
├── shared/                 Code shared by the userscript AND the server (zod schemas, policy)
│   ├── payload.js             CityReport / ReportPayload schemas
│   ├── policy.js              Active policy version, upcoming notice, retention constants
│   └── reportDedup.js
├── server/                 Express API + static hosting (the whole backend, one deployable)
│   ├── index.js               Routes and report ingestion
│   ├── db.js                   Mongo connection + index/TTL setup
│   ├── auth.js                  Login/register (bcrypt + JWT)
│   ├── teams.js                Per-world same-alliance teams, hashed invites, role-scoped cityStates resolution
│   ├── loginSessions.js
│   ├── privacyOps.js           DSAR export/delete, non-user suppression, retention purges
│   ├── database/                 Zod schema per collection (users/reports/cityState/players/suppressedPlayers/refreshTokens/teams/teamMemberships/teamInvites)
│   ├── middleware/                requireAuth, rate limiting
│   └── public/                     Static pages: index.html, install.html, login.html, login-success.html, generated privacy.html
├── scripts/
│   ├── createUser.js         CLI: create a users account
│   ├── manageTeam.js         CLI: create teams, assign leader/member roles, remove members, list teams
│   └── privacyOps.js         CLI: DSAR export/delete, suppression, world/inactivity purges, full wipe
├── build.cjs                esbuild bundling for src/ -> dist/grass-touchers.js
├── build-shell.cjs          Generates the installable *.user.js shell (dev + prod)
├── build-privacy.cjs        Compiles PRIVACY.md -> server/public/privacy.html
├── config.cjs                Dev/prod host + API base URLs, shared by build.cjs & build-shell.cjs
└── PRIVACY.md               Single source of truth for the privacy policy
```

## Advisor-gated features

Flagging towns as needing attention — and aggregating anything *across* towns — is functionality
Grepolis sells as the **Administrator** advisor (internally the `curator` premium feature), so it
may only run while that advisor is actually active on the account. That covers the whole staleness
UI: the "N stale cities" tally in the GT toolbar, the red dots stamped into the game's town group
list, and the red dot next to the current city's name (with its "Index needed!" tooltip) and on the
Defense-tab index button.

Ungated: indexing itself, the GT icon next to the city name, and that icon's plain
"Last indexed: `<time>`" tooltip — which describes only the city already on screen.

`src/gameAdvisors.js` answers "is this advisor active" by asking the game client itself, in
strongest-to-weakest order, falling through whenever a source doesn't exist in the running client
version:

1. `GameDataPremium.isAdvisorActivated('curator')` — the game's own predicate, the same one it
   uses to decide whether to grant advisor behaviour (older clients: `GameDataPremium.hasCurator()`).
2. The expiry timestamp on the `Game` object (`Game.premium_features.curator`, or
   `Game.premium_data.curator` where that's where it lives), compared against the game's
   server-synced `Timestamp.now()`. Vetoed by `Game.premium_user === false`.
3. The advisor portrait under the minimap: `.advisor.curator` without the `passive` class.

If none of them can answer, the advisor counts as **inactive** — the gate fails closed, so an
unreadable game state hides the feature rather than exposing it. State is re-read every 30s and on
every city switch, so hiring the advisor turns the staleness UI on, and letting it lapse tears the
tally and every dot back down, without a reload.

To check by hand in the game window's console:

```js
GameDataPremium.isAdvisorActivated('curator'); // → true/false
Game.premium_features;                          // → { curator: <unix seconds>, captain: ..., ... }
```

## Installing the userscript (end users)

1. Install the [Tampermonkey](https://www.tampermonkey.net/) browser extension.
2. Visit [`magiceye.grasstouchers.gg/install`](https://magiceye.grasstouchers.gg/install) and
   click **Install GT Magic Eye userscript** — Tampermonkey will prompt you to confirm.
3. Open a city in Grepolis. On first authenticated action you'll be prompted to log in via a popup
   (accounts aren't self-serve yet — ask an admin to run `npm run create-user` for you).

## Local development

### Prerequisites

- Node, via the version pinned in [`.nvmrc`](./.nvmrc): `nvm use`
- The [Tampermonkey](https://www.tampermonkey.net/) extension, for testing the userscript itself
- A MongoDB connection string (Atlas or your own)

### Setup

```bash
nvm use
npm install
cp .env.example .env         # fill in MONGODB_URI, JWT_SECRET, etc.
npm run create-user          # interactive: creates a users account for local login
```

### Running

Most work only needs the API server:

```bash
npm run server                # boots Express on :8080 (API and static pages)
```

If you're editing the userscript itself (`src/`), also run the esbuild dev server, which serves
the bundled payload on `:8000` and rebuilds on save:

```bash
npm run dev
```

Then install `dist/grass-touchers.dev.user.js` in Tampermonkey — it's a separate shell/namespace
from the prod script, pointed at your local dev hosts (see `config.cjs`), so both can be installed
side by side.

> **WSL2 note:** `localhost` port-forwarding into WSL2 is unreliable, especially after repeated
> bind/kill cycles on a port. `config.cjs` already points dev URLs at the WSL2 VM's real IP
> instead — if a browser (or the userscript, running in a Windows-side browser) can't reach
> `localhost:8080`, use that IP instead. It's recomputed on every build; check `devApiBase` in
> `config.cjs`'s output, or `ip addr show eth0` inside WSL, if it drifts after a restart.

## Building, verifying & deploying

```bash
npm run verify              # typecheck + lint + unit/integration/build/deploy-sync tests + build
npm run build:obfuscated    # obfuscated userscript bundle
npm run test:browser        # headless Chromium Grepolis E2E (plain + obfuscated) & static pages
.agents/skills/perf-health/scripts/check-perf.sh --local --strict  # browser + API + DB perf probe
./deploy staging            # synchronized Cloud Run deploy (or `./deploy --vote-deploy` in parallel)
```

See [`AGENTS.md`](./AGENTS.md) for repository invariants, [`docs/sdlc/WORKFLOW.md`](./docs/sdlc/WORKFLOW.md) for the staged SDLC process, [`docs/sdlc/DEPLOY_SYNC.md`](./docs/sdlc/DEPLOY_SYNC.md) for multi-agent deploy coordination, and [`docs/perf/PERFORMANCE_BUDGETS.md`](./docs/perf/PERFORMANCE_BUDGETS.md) for performance budgets.

`npm run build` (and Cloud Run's own `gcp-build` step, which runs the same three commands) produces:

- `dist/grass-touchers.js` — the bundled userscript payload
- `dist/grass-touchers.user.js` / `dist/grass-touchers.dev.user.js` — the installable shells
- `server/public/privacy.html` — the generated privacy policy page

`npm run build:obfuscated` additionally runs the payload (not the shell) through
`javascript-obfuscator` — a deterrent against casual copy/repurposing, not real security (it's
still JS running in the user's own browser, inspectable via devtools regardless).

## API reference

Canonical OpenAPI 3.1 contract: [`contracts/openapi.yaml`](./contracts/openapi.yaml) (verified against the live Express app by `tests/integration/openapi-contract.test.js`).

| Method | Path                          | Auth         | Notes                                            |
| ------ | ----------------------------- | ------------ | ------------------------------------------------- |
| GET    | `/`                           | —            | Static landing page                                |
| GET    | `/install`                    | —            | Static install page                                |
| GET    | `/login`                      | —            | Static popup login page (userscript flow)          |
| GET    | `/login/success`              | —            | Post-login confirmation page                       |
| GET    | `/privacy`                    | —            | Privacy policy (generated from `PRIVACY.md`)       |
| GET    | `/api/policy/status`          | —            | Active policy version + optional advance notice    |
| POST   | `/api/auth/login`             | —            | Rate-limited 10/15min per IP; returns `{ token, refreshToken }` |
| POST   | `/api/auth/refresh`           | —            | Rate-limited 60/15min per IP; rotates `{ token, refreshToken }` |
| POST   | `/api/auth/session/:sessionId`| —            | Stashes `{ token, refreshToken? }` for the polling userscript tab |
| GET    | `/api/auth/session/:sessionId`| —            | Polled by the userscript; 404 until claimed         |
| POST   | `/api/consent`                | Bearer JWT   | Records consent for `CURRENT_POLICY_VERSION`        |
| DELETE | `/api/consent`                | Bearer JWT   | Withdraws consent immediately                       |
| POST   | `/api/reports`                | Bearer JWT   | Rate-limited 200/min per account; strips suppressed |
| GET    | `/api/reports/last`           | Bearer JWT   | `?cityId=&worldId=` — own last report time only     |
| GET    | `/api/reports/cityState`      | Bearer JWT   | `?cityId=&worldId=` — own city native troops only   |
| POST   | `/api/reports/cityStates`     | Bearer JWT   | Rate-limited 120/min per account; batch (1..500 cities) scoped to `own_only` or `team_leader` (no `supportDetails`) |
| GET    | `/api/teams`                  | Bearer JWT   | Optional `?worldId=` — active team memberships      |
| POST   | `/api/teams/join`             | Bearer JWT   | Rate-limited 20/15min per IP; redeem invite code    |
| POST   | `/api/teams/:teamId/invites`  | Bearer JWT   | Team leader only; creates hashed invite (returns raw code once) |
| GET    | `/api/teams/:teamId/invites`  | Bearer JWT   | Team leader only; lists non-secret invite metadata  |
| DELETE | `/api/teams/:teamId/invites/:inviteId` | Bearer JWT | Team leader only; revokes an invite code         |
| DELETE | `/api/teams/:teamId/membership` | Bearer JWT | Leave a team immediately (`409` if sole leader)     |

## Configuration reference

Environment variables (`.env`, see `.env.example`):

| Variable       | Purpose                                                        |
| -------------- | ---------------------------------------------------------------- |
| `MONGODB_URI`  | Atlas (or self-hosted) connection string                          |
| `MONGODB_DB`   | Database name                                                     |
| `JWT_SECRET`   | HMAC secret for signing/verifying auth tokens                     |
| `PORT`               | HTTP port for the Express server (default `8080`)                                         |
| `CORS_EXTRA_ORIGINS` | Optional comma-separated extra CORS origins for local dev (e.g. `http://localhost:3000`)  |

Build-time config (`config.cjs`, not environment-driven — baked into the bundle at build time):

| Value           | Purpose                                                                    |
| --------------- | ----------------------------------------------------------------------------- |
| `prodBaseUrl`    | `https://magiceye.grasstouchers.gg` — where the prod shell loads the payload from |
| `devBaseUrl`     | WSL2 VM IP `:8000` — where the dev shell loads the payload from                    |
| `prodApiBase`    | Same host as `prodBaseUrl` in prod (one Cloud Run service serves both)             |
| `devApiBase`     | WSL2 VM IP `:8080` — separate from `devBaseUrl` since dev payload/API run on different ports |
| `staleAfterDays` | Days since a city's last report before the UI flags it as stale (default `3`)      |
