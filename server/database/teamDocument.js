import { z } from "zod";

// Per-world, single-alliance team record. Strict uniqueness on
// `{ worldId: 1, allianceId: 1 }` guarantees at most one team per alliance
// per Grepolis world (no cross-world or cross-alliance sharing).
export const TeamDocument = z.object({
  worldId: z.string().regex(/^[a-z0-9]+$/),
  allianceId: z.number().int().positive(),
  name: z.string().trim().min(1).max(120),
  createdAt: z.date(),
  createdBy: z.string().min(1),
});
