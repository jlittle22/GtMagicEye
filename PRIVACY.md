# Privacy Policy — GT Magic Eye

**Last updated:** 2026-12-12

GT Magic Eye ("the script", "the tool", "the Service") is a userscript and companion web service for the browser game Grepolis. This policy explains what data the Service collects, our legal bases for processing it, who can access it, where it is stored, how long we keep it, and how you—including players who have never installed the script—can exercise your privacy rights.

## Relationship to InnoGames

GT Magic Eye is an independent, community-built tool. It is **not affiliated with, endorsed by, sponsored by, or officially supported by InnoGames GmbH**. Grepolis is a trademark of InnoGames GmbH.

- **No InnoGames credentials or cookies:** The script never reads, accesses, stores, or transmits your InnoGames login credentials (username or password), session tokens, CSRF tokens, or browser cookies. GT Magic Eye uses its own separate account system and stores only its own authentication token in browser `localStorage`.
- **No automated crawling:** The script performs no automated crawling, background scraping, or automated gameplay. Report data is collected and sent exclusively when a logged-in, consenting user manually clicks the in-game **Index** button on a city they are actively viewing.

## Data controller & contact details

The data controller responsible for processing personal data through GT Magic Eye is:

- **Controller:** JSNL Solutions LLC (California LLC, Entity No. `202464013138`; operating GT Magic Eye / "Grass Touchers") ("we", "us")
- **Postal address:** 2108 N St Ste N, Sacramento, CA 95816, United States
- **Privacy email:** [hi@grasstouchers.gg](mailto:hi@grasstouchers.gg)

## What data is collected, and when

The script only communicates with `magiceye.grasstouchers.gg`, and only transmits game data after you are logged in and have explicitly accepted the current version of this privacy policy in the in-script consent prompt.

### Account data

Accounts are provisioned manually by an administrator (there is no self-service sign-up):

- Username and a bcrypt-hashed password (we never store or transmit plaintext passwords)
- Account creation date, approval date, last login time, last report time, consent timestamp, accepted privacy policy version, and ban status

### Report data (your own cities)

Submitted only when you manually click the **Index** button on a city you own:

- City ID and city name (city map coordinates are not currently collected)
- World ID (e.g. `us145`)
- Your in-game player ID, player name, and alliance ID
- Troop composition (unit counts) for the city: its own native units and units supporting it
- The observation timestamp (`observedAt`), server storage timestamp (`insertedAt`), your GT Magic Eye account identity (`submittedBy`), and the script version

In Grepolis, only a city's own owner can view that city's Defense tab and index it, so the city owner recorded in every report is always the logged-in, consenting script user.

*(When the staleness-check setting is enabled, switching between your cities sends a read-only request containing only the active city ID, world ID, and your auth token to look up when you last indexed that city; no troop or player data is submitted by switching cities.)*

### Data about other players (support garrisons)

When you manually click **Index** while a city's Agora Defense tab is open, Grepolis displays the per-garrison breakdown of troops supporting your city. In that case (and only while that tab is open; otherwise only merged troop totals are sent), the report also includes, for each supporting garrison:

- The supporting player's in-game player ID and player name
- The origin town's ID, town name, and map coordinates
- The support entry's in-game ID and troop composition

**Legal basis for processing other players' data:** Supporting players have not installed GT Magic Eye or consented to it. We process this limited, pseudonymous in-game information on the basis of **legitimate interest** (GDPR Art. 6(1)(f))—specifically, the legitimate interest of the defending city's owner and their same-alliance leadership in coordinating in-game defense using information Grepolis already displays to the city owner. We minimize privacy impact by collecting no real-world personal data (no real names, email addresses, or contact details), keeping all reports strictly private (never public and never visible to other alliances), enforcing short automatic retention periods, and honoring unconditional opt-out and deletion requests. Because we hold no contact details for non-user players, notice is provided publicly via this policy in accordance with GDPR Art. 14(5)(b).

**How other players can check, object to, or delete their data without an account:** You do **not** need a GT Magic Eye account to find out what data we hold about you, object to processing, or have your data deleted. Contact us at [hi@grasstouchers.gg](mailto:hi@grasstouchers.gg) (or at our postal address above) and provide:

- Your **Grepolis world ID** (e.g. `us145`)
- Your **in-game player name** and/or **in-game player ID**
- Whether you are requesting an **access export**, **deletion**, and/or an **objection (opt-out)** from future collection

To prevent impersonation (so an opposing player cannot request your garrison information or abuse deletion), we may ask you to confirm control of that Grepolis account via a quick, credential-free check (such as temporarily placing a short verification code in your in-game player profile text or sending an in-game message). We will **never** ask for your InnoGames password, session tokens, or a GT Magic Eye account.

Once verified:

- For an **access request**, we will send you a structured JSON copy of all records referencing you (excluding other players' private data).
- For a **deletion or objection (opt-out) request**, we will permanently scrub your support entries from all existing reports and city projections and record your `{worldId, playerId}` on a minimal suppression list so future report submissions automatically discard your support garrisons before storage until that world closes.

### IP addresses, sessions, and server logs

- **Application rate limiting & login relay:** IP addresses used for brute-force rate limiting (on login, token refresh, and team-join endpoints) and short-lived cross-origin login relay tokens are held strictly in volatile server memory (RAM) and are never written to our database.
- **Infrastructure logs:** Like any web service, HTTP requests to `magiceye.grasstouchers.gg` (including client IP addresses, request paths, and timestamps) and standard container output are logged automatically by Google Cloud Run / Google Cloud Logging for operational reliability and security, subject to the fixed retention window below.

We do not use cookies, analytics trackers, advertising identifiers, or third-party tracking scripts.

## Legal bases for processing

Where EU/EEA or UK data protection law (GDPR / UK GDPR) applies, we rely on the following legal bases:

| Processing activity | Data involved | Legal basis |
| --- | --- | --- |
| Provisioning and authenticating GT Magic Eye accounts | Username, bcrypt password hash, account timestamps | Performance of a contract / requested service (Art. 6(1)(b)) |
| Enforcing account bans and preventing abuse | Account status, rate-limit counters | Legitimate interest in service integrity (Art. 6(1)(f)) |
| Collecting and storing troop reports for your own cities | Report data for your cities, player ID/name, alliance ID | Explicit consent (Art. 6(1)(a)), withdrawable at any time |
| Recording consent timestamps and accepted policy versions | `consentedAt`, `consentedPolicyVersion` | Legal obligation / demonstrating consent (Art. 6(1)(c), Art. 7(1)) |
| Processing support garrison details about other players | Supporting player ID/name, origin town, support troop counts | Legitimate interest in defensive alliance coordination (Art. 6(1)(f)) |
| IP rate limiting and HTTP infrastructure security logs | IP address, request metadata | Legitimate interest in protecting accounts and infrastructure (Art. 6(1)(f)) |
| Honoring non-user objections via suppression list | `{worldId, playerId}` suppression record | Legal obligation to respect right to object (Art. 6(1)(c), Art. 21) |
| Complying with binding legal requests | Relevant account or report records | Legal obligation (Art. 6(1)(c)) |

## Who can see the data & strict no-sharing commitments

### Individual visibility (default)

By default, when you have not joined a team for a given Grepolis world, report data you submit is accessible **only** to:

- **You** (the submitting user)—you can query only your own submitted reports and city states (enforced server-side by account ID); and
- **The project operator/administrator**, strictly as necessary to operate and maintain the service, prevent abuse, and fulfill user or InnoGames data requests.

### Invite-only teams (per-world, single-alliance)

GT Magic Eye supports invite-only **teams** strictly scoped to a **single Grepolis alliance on a single world**. If you explicitly choose to join a same-alliance team via a leader-issued invite code, aggregate city troop snapshots (`cityState`: native troop counts, aggregate support totals, and observation timestamps—not individual supporter breakdowns) for your cities in that alliance on that world are visible **only** to:

- **You** (the submitting user); and
- **Designated team leaders** of that same-alliance team.

If you leave or are removed from a team, your own access to that team (including any leader access) is revoked immediately and no future reports you submit will be shared with that team. Snapshots already submitted while you were on the team remain available to that team's leaders until they expire under our retention schedule (90 days / world close), are overwritten by a report submitted outside the team, or are deleted upon an erasure request (GDPR Art. 17).

### Specific no-sharing & prohibited-use commitments

- **Never visible to other alliances or the public:** Report data will never be shared with other alliances, made viewable across alliances, or published publicly.
- **No commercial use:** We will never sell, rent, license, monetize, or use collected data for advertising or any commercial purpose.
- **No dataset combination or AI training:** We will never combine or enrich collected data with other datasets (such as third-party Grepolis databases or external trackers), publish it, or use it to train artificial intelligence or machine learning models.
- **No transfer on change of ownership:** Collected data will never be transferred, sold, assigned, or handed over to another person or entity if the project changes hands or ownership.
- **Deletion on shutdown or withdrawal of approval:** If GT Magic Eye shuts down, or if InnoGames requests deletion or withdraws approval for the script, all collected data (reports, city states, player records, suppression records, and user accounts) will be permanently deleted (within 30 days on shutdown, or promptly upon InnoGames's request).

## Hosting providers, locations & international transfers

We use the following infrastructure providers to operate GT Magic Eye:

| Provider | Role | Server location |
| --- | --- | --- |
| **Google Cloud Platform** (Cloud Run & Cloud Logging) | Application server, API, static hosting, and HTTP infrastructure logs | `us-west1` — The Dalles, Oregon, United States |
| **MongoDB Atlas** (hosted on Amazon Web Services) | Primary database storing accounts, reports, projections, and suppression records | `us-west-2` — Oregon, United States |
| **GoDaddy** | Domain registration and DNS for `grasstouchers.gg` (traffic routes directly to Google Cloud Run with no third-party CDN/proxy) | United States |
| **Domain email hosting** (`hi@grasstouchers.gg`) | Receiving and replying to privacy and support emails | United States |

**International data transfers:** Because our hosting infrastructure is located in the United States, data from users or players located in the EU/EEA, United Kingdom, or Switzerland is transferred to and processed in the United States. Both **Google LLC** and **MongoDB, Inc.** are certified under the **EU-U.S. Data Privacy Framework (DPF)** (including the UK Extension and Swiss-U.S. DPF), supplemented by the European Commission's **Standard Contractual Clauses (SCCs)** under their respective Data Processing Addendums.

## Data retention

We do **not** retain personal data indefinitely. Data is automatically deleted or purged according to the following schedule:

| Data category | Retention period | Enforcement |
| --- | --- | --- |
| Historical troop reports (`reports`) | Up to **90 days** from submission, and permanently deleted within **30 days after the Grepolis world closes** | Automated MongoDB TTL index (`90d`) + world-close purge |
| Current city & player projections (`cityState`, `players`) | Deleted within **30 days after the Grepolis world closes**, with a **90-day** inactivity safety cap | World-close purge + automated MongoDB TTL index (`90d`) |
| User accounts (`users`) | Deleted after **12 months** of inactivity (measured by the most recent of login, report submission, or account creation), or sooner upon request—along with all submitted reports, projections, and team memberships | Periodic inactivity purge + on-demand deletion |
| Per-world teams, memberships & hashed invite codes (`teams`, `teamMemberships`, `teamInvites`) | Deleted within **30 days after the Grepolis world closes**; invite codes expire automatically after **1 hour to 30 days** (default **7 days**); memberships removed immediately when leaving or on account deletion | World-close purge + automated MongoDB TTL index on invites + on-demand removal |
| Login relay sessions (`loginSessions`) | Maximum **5 minutes** (single-use; deleted immediately once retrieved) | In-memory TTL sweep |
| Application rate-limiting counters (IP / username) | **15 minutes** (IP-based login, refresh, and team-join limits) / **1 minute** (account-based report and batch city-state limits) | Volatile server RAM only (never stored in database) |
| Infrastructure HTTP access & server logs (Google Cloud Logging) | **30 days** (includes client IP addresses and request metadata) | Automatic Google Cloud Logging log-bucket expiration |
| Non-user opt-out suppression records (`suppressedPlayers`) | Kept only until the relevant Grepolis world closes (or until the player withdraws their objection) | World-close purge |
| Database backups | No automated database backups are maintained; deletions take effect immediately in the active database | Immediate removal |

## Your rights

Under the GDPR and comparable privacy laws, both GT Magic Eye users and non-user Grepolis players have the following rights:

- **Right of access (Art. 15):** Request confirmation of whether we process data about you and receive a copy of that data.
- **Right to rectification / correction (Art. 16):** Ask us to correct inaccurate or incomplete personal data we hold about you.
- **Right to erasure / deletion (Art. 17):** Request deletion of your account, submitted reports, or any support garrison data referencing you.
- **Right to restriction of processing (Art. 18):** Request that we restrict processing of your data in certain circumstances (for example, while verifying accuracy or handling an objection).
- **Right to object (Art. 21):** Object at any time to processing based on legitimate interest—in particular, non-user players may object to appearing in support garrison reports, upon which we will delete existing entries and suppress future collection.
- **Right to data portability (Art. 20):** Receive the personal data you provided to us (processed by consent or contract) in a structured, commonly used, machine-readable format (JSON).
- **Right to withdraw consent (Art. 7(3)):** If you have a GT Magic Eye account, you can withdraw your consent at any time via the **Consent to privacy policy** toggle in the in-script Settings menu (which immediately stops all further data collection) or by contacting us. Withdrawing consent does not affect the lawfulness of processing carried out before withdrawal.
- **Right to lodge a complaint (Art. 77):** You have the right to lodge a complaint with your local data protection supervisory authority—for EU/EEA residents, a directory of national supervisory authorities is available from the European Data Protection Board at [https://edpb.europa.eu/about-edpb/about-edpb/members_en](https://edpb.europa.eu/about-edpb/about-edpb/members_en) (and for UK residents, the ICO at [https://ico.org.uk](https://ico.org.uk)).

To exercise any of these rights, contact us using the details in **Data controller & contact details** above. We respond to all verified requests without undue delay and within **30 days**.

## Security & data breaches

We protect data using HTTPS/TLS encryption in transit, bcrypt password hashing, signed authentication tokens validated against live account ban and consent status on every request, strict server-side access scoping (per-user by default, or per-world same-alliance team leader only where teammates explicitly opt in), and rate limiting against brute-force attacks. Because no online service can guarantee absolute security, please use a unique password for GT Magic Eye that you do not reuse on Grepolis or any other site.

**Data breach notification:** If we become aware of a personal data breach affecting GT Magic Eye, we will immediately investigate and take steps to contain it. Where required by law (GDPR Art. 33), we will notify the competent data protection supervisory authority without undue delay and, where feasible, within **72 hours**. When a breach is likely to result in a risk to individuals, we will notify **affected users** without undue delay (via in-script/dashboard notice and direct contact channels) describing what happened, what data was affected, and steps taken. We will also **promptly notify InnoGames** of any data breach affecting Grepolis player data or the GT Magic Eye service.

## Disclosure for legal reasons

We may disclose account or report data only where strictly required to comply with a binding legal obligation or lawful government/court order, or where strictly necessary to investigate suspected abuse of the Service or establish, exercise, or defend legal claims.

## Children's privacy

GT Magic Eye is an add-on for Grepolis and is not directed at children under 16 (or the applicable age of digital consent in your jurisdiction). We do not knowingly collect personal data from children. If you believe a child's personal data has been provided to us, please contact us and we will delete it promptly.

## Changes to this policy

We do **not** treat continued use of the script as automatic acceptance of material policy changes.

- **Advance notice:** Before any **material change** takes effect (such as changes to what data is collected, who can access it, retention periods, or your privacy rights), we will notify users **at least 14 days in advance** via an in-script / dashboard notice and by updating this page with the upcoming effective date and summary of changes.
- **Renewed consent:** Whenever a material change affects consent-based processing, GT Magic Eye will automatically require your **explicit renewed consent** via the in-script consent prompt before sending any further data. If you choose not to consent, no further data will be collected.
- **Minor clarifications:** Non-material edits (such as fixing typos or updating formatting without changing our data practices) will update the "Last updated" date above.

## Contact

For privacy questions, data subject requests (access, correction, deletion, restriction, objection, portability), or concerns:

- **Controller:** JSNL Solutions LLC (California LLC, Entity No. `202464013138`)
- **Email:** [hi@grasstouchers.gg](mailto:hi@grasstouchers.gg)
- **Postal address:** 2108 N St Ste N, Sacramento, CA 95816, United States
