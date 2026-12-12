# Review & Verification Report: <Feature Title>

## Automated Checks
- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm test` (unit + MongoDB/Express integration + build/policy parity + `deploy-sync.py` unittest)
- [ ] `npm run build` and `npm run build:obfuscated`

## Headless Chromium Grepolis Harness & Static Pages (`npm run test:browser`)
- [ ] Plain `dist/grass-touchers.js` E2E: unauth `!` → `/login?session=` → consent → Index (`204` + green flash + tooltip) → `curator` active/lapsed teardown
- [ ] Obfuscated `dist/grass-touchers.js` E2E passes identically
- [ ] Static pages (`/`, `/install`, `/login`, `/login/success`, `/privacy`) verified on Desktop (`1440×900`) and Mobile (`390×844`, `360×800`) with `scrollWidth <= innerWidth` and `/login` autofill attributes intact
- [ ] Visually inspected rendered screenshots (when UI/layout changed)
- [ ] Verified 0 browser console, uncaught runtime, and unexpected HTTP `>= 400` errors

## InnoGames & GDPR Compliance Audit
- [ ] `curator` gate fails closed when globals/DOM missing and tears down dots cleanly on lapse
- [ ] `428` consent check verified against MongoDB on every request (revocation immediately invalidates prior JWT)
- [ ] GDPR Art. 21 suppression strips opted-out players and fails closed (`500`) on lookup error
- [ ] `PRIVACY.md` ↔ `server/public/privacy.html` ↔ `shared/policy.js` parity test green

## Performance & DB Health (`perf-health`)
- Command: `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`
- Health Score: `__/100` (`PASS` / `WARN` / `FAIL`)
- Bundle sizes: plain `__ KB`, obfuscated `__ KB`
- Browser metrics: boot `__ ms`, 500 muts/s burst `__ ms` (`__` Long Tasks), scrape P95 `__ ms`, detached nodes `+__`, heap `+__ MB`
- API & DB metrics: 1-city P95 `__ ms`, 50-city P95 `__ ms`, `/last` P95 `__ ms`, `COLLSCAN`: `0`

## Reviewer Findings (Builder != Judge)
- Correctness / edge cases:
- Compliance (InnoGames / GDPR):
- Performance / memory regressions:

## Release Gate
- Ready to deploy (`./deploy --vote-deploy --agent <slug> --target <staging|prod|all>`): Yes / No
