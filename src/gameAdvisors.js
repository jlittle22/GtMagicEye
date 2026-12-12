import { Logger } from "./logger.js";

const logger = new Logger("advisors");

// Grepolis' internal slug for the advisor the UI calls "Administrator" —
// the one that unlocks town groups and the cross-town overviews. Every
// game-side API below is keyed by these slugs (curator, trader, priest,
// commander, captain), never by the localized display name.
export const CURATOR = "curator";

// The payload runs in page context (Tampermonkey injects it as a <script>
// tag — see build-shell.cjs), so the game's own globals are directly
// readable here, the same way index.js already reads window.Game.townId.
// They're still read defensively: a userscript loading before/alongside the
// game's bootstrap can see a half-initialized window.
/**
 * @template {keyof Window} K
 * @param {K} name
 * @returns {Window[K] | undefined}
 */
function readGlobal(name) {
  try {
    return window[name];
  } catch {
    return undefined;
  }
}

// Game-side seconds-resolution clock, kept in sync with the server — the
// expiry values in Game.premium_features are in the same unit/epoch, so
// comparing against this rather than the local clock avoids a skewed
// client wrongly deciding an advisor is (or isn't) still running.
function gameNowSeconds() {
  const ts = readGlobal("Timestamp");
  if (ts && typeof ts.now === "function") {
    const now = Number(ts.now());
    if (Number.isFinite(now)) return now;
  }
  return Date.now() / 1000;
}

// Advisor expiries come through as a unix timestamp. Values are seconds in
// every version we've seen, but a millisecond value is unmistakable at this
// magnitude (seconds won't reach 1e12 until the year 33658), so normalizing
// costs nothing and keeps a unit change from silently reading as "active
// forever".
function expirySeconds(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num > 1e12 ? num / 1000 : num;
}

// Game.premium_features[slug] is the expiry timestamp; Game.premium_data[slug]
// is the advisor's metadata (display name, icon offsets, ...) — but which of
// the two carries the timestamp has moved between client versions, so both
// are accepted and identified by shape: a bare number, or an object with a
// recognizable expiry field.
const EXPIRY_FIELDS = ["expires_at", "expiresAt", "until", "value", "end_at"];

function readExpiry(container, slug) {
  if (!container || typeof container !== "object") return null;

  const entry = container[slug];
  if (entry == null) return null;
  if (typeof entry === "number" || typeof entry === "string") {
    return expirySeconds(entry);
  }
  if (typeof entry === "object") {
    for (const field of EXPIRY_FIELDS) {
      const seconds = expirySeconds(entry[field]);
      if (seconds != null) return seconds;
    }
  }
  return null;
}

// Ordered strongest-to-weakest. Each returns true/false when it can answer
// for this slug, or null when that source isn't present in this client
// version — so a missing source falls through to the next one instead of
// answering "inactive" and masking the ones that do work.
const DETECTORS = [
  // The game's own helper, and the authority when it exists: it's what the
  // game itself calls to decide whether to grant advisor behaviour.
  function fromGameDataPremium(slug) {
    const gdp = readGlobal("GameDataPremium");
    if (!gdp) return null;
    if (typeof gdp.isAdvisorActivated === "function") {
      return Boolean(gdp.isAdvisorActivated(slug));
    }
    // Older clients exposed per-advisor predicates instead.
    const predicate = `has${slug.charAt(0).toUpperCase()}${slug.slice(1)}`;
    if (typeof gdp[predicate] === "function") {
      return Boolean(gdp[predicate]());
    }
    return null;
  },

  // Expiry timestamp on the Game object. Vetoed by premium_user === false:
  // a stale expiry can outlive the account's premium state, and showing
  // advisor-gated UI to someone without the advisor is the failure mode
  // worth avoiding here (see isAdvisorActive's fail-closed default).
  function fromGameExpiry(slug) {
    const game = readGlobal("Game");
    if (!game || typeof game !== "object") return null;

    const expiry =
      readExpiry(game.premium_features, slug) ??
      readExpiry(game.premium_data, slug);
    if (expiry == null) return null;
    if (game.premium_user === false) return false;

    return expiry > gameNowSeconds();
  },

  // Last resort: the advisor portraits under the minimap. The game marks an
  // un-hired advisor's portrait `passive`, so the class is only meaningful
  // when the portrait itself is in the DOM.
  function fromAdvisorPortrait(slug) {
    const el = document.querySelector(`.advisor.${slug}`);
    if (!el) return null;
    return !el.classList.contains("passive");
  },
];

// Returns { active, source } — source names which detector answered, or
// "unknown" when none of them could, which is reported as inactive. Failing
// closed is deliberate: this gates functionality that's only meant to exist
// alongside the advisor, so an unreadable game state has to mean "don't
// show it", not "show it anyway".
export function describeAdvisorState(slug = CURATOR) {
  for (const detect of DETECTORS) {
    let answer = null;
    try {
      answer = detect(slug);
    } catch (err) {
      logger.error(`${detect.name} threw, trying next source`, err);
      continue;
    }
    if (answer === null || answer === undefined) continue;
    return { active: answer, source: detect.name };
  }
  return { active: false, source: "unknown" };
}

export function isAdvisorActive(slug = CURATOR) {
  return describeAdvisorState(slug).active;
}

// Advisors can be hired (or expire) mid-session, so anything gated on one
// has to be able to turn on and off without a page reload. All three
// sources above are synchronous local reads — no network, no game API call
// — so polling them is cheap; there's no game-side event for advisor
// activation that we've found to subscribe to instead.
const ADVISOR_POLL_MS = 30 * 1000;

// Calls onChange(active) once with the current state, then again only when
// it flips. Returns { stop, recheck } — recheck is for callers that already
// have a cheaper "something happened" signal than the poll interval (e.g. a
// city switch), which mainly matters at startup: if the payload is injected
// before the game finishes bootstrapping, the first read can land while the
// globals above are still missing and would otherwise stay "inactive" until
// the next poll.
export function watchAdvisor(onChange, slug = CURATOR) {
  let last = null;

  const check = () => {
    const { active, source } = describeAdvisorState(slug);
    if (active === last) return;
    last = active;
    logger.log(`${slug} ${active ? "active" : "inactive"} (via ${source})`);
    onChange(active);
  };

  check();
  const timer = setInterval(check, ADVISOR_POLL_MS);
  return { stop: () => clearInterval(timer), recheck: check };
}
