import { z } from 'zod';

// Shape of a document in the `users` collection. _id is omitted here since
// MongoDB assigns it on insert.
export const UserDocument = z.object({
  username: z.string(),
  passwordHash: z.string(),
  createdAt: z.date(),
  approvedAt: z.date().nullable().default(null),
  lastLoggedInAt: z.date().nullable().default(null),
  lastReportedAt: z.date().nullable().default(null),
  // When the user accepted the privacy policy and which policy version they
  // consented to. Defaults to null on insert; both are set by POST /api/consent
  // and cleared by DELETE /api/consent. Comparing consentedPolicyVersion
  // against CURRENT_POLICY_VERSION (shared/policy.js) lets material policy
  // updates trigger renewed explicit consent automatically via HTTP 428.
  consentedAt: z.date().nullable().default(null),
  consentedPolicyVersion: z.string().nullable().default(null),
  // Set manually (no admin route for this yet) to ban an account.
  bannedSince: z.date().nullable().default(null),
});
