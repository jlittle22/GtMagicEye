// Pure ingestion helpers shared by POST /api/reports and unit tests.

// Mongo's driver serializes explicit `undefined` values rather than
// omitting them, which would turn "this report didn't capture a field" into
// "overwrite the projection's existing value with null" on the next upsert.
// Stripping them keeps partial updates partial while preserving 0, false, "",
// and explicit null values.
export function stripUndefined(obj) {
  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

// Removes supportDetails entries belonging to non-user players who have
// exercised their right to object (suppressedPlayers) and subtracts their
// unit counts from supportTroops so no data derived from an opted-out player
// is persisted.
export function stripSuppressedSupport(doc, suppressedByWorld) {
  if (!doc.supportDetails || doc.supportDetails.length === 0) return doc;
  const suppressed = suppressedByWorld.get(doc.worldId);
  if (!suppressed || suppressed.size === 0) return doc;

  const remaining = [];
  const removed = [];
  for (const detail of doc.supportDetails) {
    if (detail.originPlayerId != null && suppressed.has(detail.originPlayerId)) {
      removed.push(detail);
    } else {
      remaining.push(detail);
    }
  }
  if (removed.length === 0) return doc;

  let adjustedSupportTroops = doc.supportTroops;
  if (doc.supportTroops) {
    adjustedSupportTroops = { ...doc.supportTroops };
    for (const detail of removed) {
      for (const [unit, count] of Object.entries(detail.troops || {})) {
        const nextCount = (adjustedSupportTroops[unit] || 0) - count;
        if (nextCount > 0) {
          adjustedSupportTroops[unit] = nextCount;
        } else {
          delete adjustedSupportTroops[unit];
        }
      }
    }
  }

  return {
    ...doc,
    supportDetails: remaining,
    ...(adjustedSupportTroops !== undefined ? { supportTroops: adjustedSupportTroops } : {}),
  };
}
