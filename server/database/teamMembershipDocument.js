import { z } from "zod";
import { ObjectId } from "mongodb";

export const TeamRole = z.enum(["member", "leader"]);

// Active membership linking a GT Magic Eye user account to a single team on a
// given Grepolis world. Unique index on `{ worldId: 1, userId: 1 }` mirrors
// Grepolis's one-alliance-per-world invariant.
export const TeamMembershipDocument = z.object({
  teamId: z.instanceof(ObjectId),
  worldId: z.string().regex(/^[a-z0-9]+$/),
  userId: z.instanceof(ObjectId),
  role: TeamRole,
  joinedAt: z.date(),
  invitedByCodeId: z.instanceof(ObjectId).optional(),
});
