import { z } from 'zod';
import { ObjectId } from 'mongodb';

// Shape of a document in the `refreshTokens` collection. Stores only SHA-256
// hashes (never plaintext tokens). `expiresAt` slides forward on each refresh
// up to the hard `maxExpiresAt` ceiling (365d from login), and MongoDB's TTL
// index automatically deletes expired documents.
export const RefreshTokenDocument = z.object({
  userId: z.instanceof(ObjectId),
  familyId: z.string(),
  tokenHash: z.string().length(64),
  previousTokenHash: z.string().length(64).optional(),
  rotatedAt: z.date().optional(),
  createdAt: z.date(),
  lastUsedAt: z.date(),
  expiresAt: z.date(),
  maxExpiresAt: z.date(),
});
