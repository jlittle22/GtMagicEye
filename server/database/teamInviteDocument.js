import { z } from "zod";
import { ObjectId } from "mongodb";

// Hashed invite code created by an active team leader so teammates in the same
// alliance/world can explicitly opt in to sharing cityState snapshots. Raw
// invite codes are never stored — only SHA-256 `codeHash` and a short
// non-secret `codePrefix` for leader UI identification. MongoDB TTL index on
// `expiresAt` automatically removes expired invites.
export const TeamInviteDocument = z.object({
  teamId: z.instanceof(ObjectId),
  worldId: z.string().regex(/^[a-z0-9]+$/),
  codeHash: z.string().length(64),
  codePrefix: z.string().min(1).max(12),
  label: z.string().trim().min(1).max(120).optional(),
  createdByUserId: z.instanceof(ObjectId),
  createdAt: z.date(),
  expiresAt: z.date(),
  maxUses: z.number().int().positive().nullable(),
  useCount: z.number().int().nonnegative(),
  revokedAt: z.date().optional(),
});
