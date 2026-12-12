// Single source of truth for the active privacy policy version and optional
// advance notice of upcoming material changes.
//
// Bump CURRENT_POLICY_VERSION whenever a material policy change takes effect
// (new data collected, new access/sharing scope, new legal basis, etc.). Every
// authenticated API request compares the user's stored `consentedPolicyVersion`
// against this value and responds with HTTP 428 on mismatch, prompting the user
// to explicitly re-consent in the userscript before any further data is sent.
export const CURRENT_POLICY_VERSION = "2026-12-12";

// Set to `{ version, effectiveDate, summary }` at least 14 days before a
// material change takes effect so the userscript/dashboard can surface an
// advance notice to users before CURRENT_POLICY_VERSION is bumped. Keep `null`
// when no upcoming material change is scheduled.
export const UPCOMING_POLICY_NOTICE = null;

// Concrete retention windows shared by MongoDB TTL indexes (server/db.js),
// operational purge scripts (server/privacyOps.js), and PRIVACY.md.
export const REPORT_RETENTION_DAYS = 90;
export const REPORT_RETENTION_SECONDS = REPORT_RETENTION_DAYS * 24 * 60 * 60;
export const INACTIVE_ACCOUNT_DAYS = 365;
export const WORLD_CLOSE_GRACE_DAYS = 30;
