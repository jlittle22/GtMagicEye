import { z } from 'zod';

// Minimal opt-out / suppression record for non-user players who have exercised
// their right to object (GDPR Art. 21) to appearing in `supportDetails`.
// Deliberately stores only the world + stable Grepolis player ID (no player
// name, email, or contact details) and is purged when the world closes.
export const SuppressedPlayerDocument = z.object({
  worldId: z.string(),
  playerId: z.number().int(),
  suppressedAt: z.date(),
});
