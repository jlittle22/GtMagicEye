# Implementation Plan: <Feature Title>

Linked spec: `spec.md`

## Affected Files
- `path/to/file.js` — summary of change

## Ordered Execution Steps
1. Step 1 (smallest testable slice)
2. Step 2
3. Tests, Chromium harness & performance verification

## Risks & Rollback
- Key risk:
- Staging-first plan: (deploy `staging`, run live smoke check, then promote `prod`)
- Rollback path: (e.g., `git revert` or `gcloud run services update-traffic grass-touchers --to-revisions=<previous>=100 --project=grass-touchers-b9882344 --region=us-west1`)

## Verification Commands
- `npm run typecheck`
- `npm run lint`
- `npm test`
- `npm run build && npm run build:obfuscated`
- `npm run test:browser`
- `.agents/skills/perf-health/scripts/check-perf.sh --local --strict`
