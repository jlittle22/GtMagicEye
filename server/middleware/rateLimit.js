import rateLimit from "express-rate-limit";

// Runs after requireAuth, so req.user is populated — key by account rather
// than IP so it actually stops a single spamming user, not just their NAT.
export function createReportsLimiter(overrides = {}) {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.user.username,
    message: { error: "too many reports submitted, slow down" },
    ...overrides,
  });
}

// No user identity yet at this point, so this is IP-keyed (rate-limit's
// default) to blunt credential-stuffing / brute force attempts.
export function createLoginLimiter(overrides = {}) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "too many login attempts, try again later" },
    ...overrides,
  });
}

// IP-keyed guard against refresh-token flooding while remaining generous enough
// for users behind shared NAT running multiple worlds/tabs.
export function createRefreshLimiter(overrides = {}) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "too many refresh attempts, try again later" },
    ...overrides,
  });
}

// Account-keyed guard for batch city-intel reads (POST /api/reports/cityStates).
// Runs after requireAuth so req.user is populated. Generous enough for wide
// 5,000-city Timing Circles (10 chunks) + rapid scenario re-runs while blocking scraping.
export function createCityStatesLimiter(overrides = {}) {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.user.username,
    message: { error: "too many city state requests, slow down" },
    ...overrides,
  });
}

// IP-keyed guard against invite-code brute forcing on POST /api/teams/join.
export function createTeamJoinLimiter(overrides = {}) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "too many team join attempts, try again later" },
    ...overrides,
  });
}

export const reportsLimiter = createReportsLimiter();
export const loginLimiter = createLoginLimiter();
export const refreshLimiter = createRefreshLimiter();
export const cityStatesLimiter = createCityStatesLimiter();
export const teamJoinLimiter = createTeamJoinLimiter();
