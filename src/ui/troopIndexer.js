import { SECONDARY_COLOR, PRIMARY_COLOR, WARNING_YELLOW, WARNING_RED } from "./theme.js";
import logoIcon from "../../assets/logo-icon.png";
import { FEATURE_FLAGS } from "../featureFlags.js";

const UNIT_BOX_SELECTOR = ".nui_units_box";
const DEFENSE_HEADER_SELECTOR = "#defense_header";
const DEFENSE_BUTTON_ID = "gt-index-troops-btn-defense";

// Lightweight probe instrumentation gated behind `window.__GTME_PERF__` —
// zero allocations or performance.mark overhead during normal Grepolis play.
function getPerfTracker() {
  if (typeof window === "undefined" || !window.__GTME_PERF__) return null;
  if (window.__GTME_PERF__ === true) {
    window.__GTME_PERF__ = {
      observerCallbacks: 0,
      observerFlushes: 0,
      scrapeCount: 0,
      lastScrapeMs: 0,
      scrapeSamplesMs: [],
    };
  }
  return window.__GTME_PERF__;
}

function recordScrapeTiming(startMs) {
  const perf = getPerfTracker();
  if (!perf) return;
  const elapsed = performance.now() - startMs;
  perf.scrapeCount += 1;
  perf.lastScrapeMs = elapsed;
  perf.scrapeSamplesMs.push(elapsed);
  if (perf.scrapeSamplesMs.length > 200) {
    perf.scrapeSamplesMs.shift();
  }
}

// Coalesces bursty document.body MutationObserver notifications to at most one
// DOM read per animation frame (falling back to microtask when rAF is absent)
// and cancels any pending flush on disconnect().
function createCoalescedObserver(run) {
  let scheduled = false;
  let rafId = null;
  let disconnected = false;

  const flush = () => {
    scheduled = false;
    rafId = null;
    if (disconnected) return;
    const perf = getPerfTracker();
    if (perf) {
      perf.observerFlushes += 1;
      performance.mark?.("gtme:observer-flush-start");
    }
    run();
    if (perf) {
      performance.mark?.("gtme:observer-flush-end");
      try {
        performance.measure?.(
          "gtme:observer-flush",
          "gtme:observer-flush-start",
          "gtme:observer-flush-end",
        );
      } catch {
        // ignore missing mark in stripped environments
      }
    }
  };

  const observer = new MutationObserver(() => {
    const perf = getPerfTracker();
    if (perf) perf.observerCallbacks += 1;
    if (scheduled || disconnected) return;
    scheduled = true;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(flush);
    } else {
      queueMicrotask(flush);
    }
  });

  const originalDisconnect = observer.disconnect.bind(observer);
  observer.disconnect = () => {
    disconnected = true;
    scheduled = false;
    if (
      rafId !== null &&
      typeof window !== "undefined" &&
      typeof window.cancelAnimationFrame === "function"
    ) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    originalDisconnect();
  };

  return observer;
}

export function readCurrentCityTroops() {
  const perf = getPerfTracker();
  const startMs = perf ? performance.now() : 0;
  const box = document.querySelector(UNIT_BOX_SELECTOR);
  if (!box) return null;

  const troops = {};
  box.querySelectorAll(".unit_icon40x40.unit[data-type]").forEach((el) => {
    const type = el.getAttribute("data-type");
    const valueEl = el.querySelector(".value");
    const count = valueEl ? parseInt(valueEl.textContent || "", 10) : NaN;
    if (type && Number.isFinite(count)) {
      troops[type] = count;
    }
  });
  if (perf) recordScrapeTiming(startMs);
  return troops;
}

// e.g. "us145.grepolis.com" -> "us145". Grepolis puts the world on the
// subdomain, so this is derivable anywhere the script runs in-game.
const WORLD_ID_PATTERN = /^([a-z0-9]+)\.grepolis\.com$/i;

export function readWorldId() {
  const match = window.location.hostname.match(WORLD_ID_PATTERN);
  return match ? match[1] : null;
}

const TOWN_NAME_SELECTOR = ".town_name_area .town_name";

// Part of the persistent top toolbar (with the prev/next-town arrows), unlike
// the coordinates popup or the Defense tab — always available.
export function readCurrentCityName() {
  const el = document.querySelector(TOWN_NAME_SELECTOR);
  const name = el?.textContent.trim();
  return name || null;
}

const DEFENSE_BOX_SELECTOR = "#place_defense";

// The town/player links in the Defense tab encode their data as base64 JSON
// in the href, e.g. #eyJpZCI6MTY2MSwiaXgiOjQ0OSwiaXkiOjUxNCwidHAiOiJ0b3duIiwibmFtZSI6IkludGVncmF0ZWQgQ2lyY3VpdCJ9
// -> {"id":1661,"ix":449,"iy":514,"tp":"town","name":"Integrated Circuit"}
export function decodeHashPayload(href) {
  if (!href || !href.startsWith("#")) return null;
  try {
    return JSON.parse(atob(href.slice(1)));
  } catch {
    return null;
  }
}

function readUnitCounts(li) {
  const troops = {};
  li.querySelectorAll(".place_unit[data-unit_id]").forEach((unitEl) => {
    const type = unitEl.dataset.unit_id;
    const count = parseInt(unitEl.dataset.unit_count, 10);
    if (type && Number.isFinite(count)) {
      troops[type] = (troops[type] || 0) + count;
    }
  });
  return troops;
}

function mergeCounts(target, source) {
  for (const [type, count] of Object.entries(source)) {
    target[type] = (target[type] || 0) + count;
  }
}

// Splits native vs incoming-support troops, plus per-origin support detail,
// using the Agora ("Place" building) Defense tab. Unlike .nui_units_box, this
// element only exists in the DOM while that window is open (it's a jQuery-UI
// dialog created on open, removed on close) — returns null if it isn't, so
// the caller can fall back.
export function readCityDefenseBreakdown() {
  const perf = getPerfTracker();
  const startMs = perf ? performance.now() : 0;
  const box = document.querySelector(DEFENSE_BOX_SELECTOR);
  if (!box) return null;

  const native = {};
  const support = {};
  const supportDetails = [];

  box.querySelectorAll(".game_list > li.place_units").forEach((li) => {
    if (li.id === "support_units") return; // merged total row, redundant with .nui_units_box

    const troops = readUnitCounts(li);

    if (!li.classList.contains("support_units_from_other_town")) {
      mergeCounts(native, troops);
      return;
    }

    mergeCounts(support, troops);

    const town = decodeHashPayload(
      li.querySelector(".gp_town_link")?.getAttribute("href"),
    );
    const player = decodeHashPayload(
      li.querySelector(".gp_player_link")?.getAttribute("href"),
    );
    const supportId = parseInt((li.id || "").replace("support_units_", ""), 10);

    supportDetails.push({
      ...(Number.isFinite(supportId) ? { supportId } : {}),
      ...(town
        ? {
            originTownId: town.id,
            originTownName: town.name,
            originX: town.ix,
            originY: town.iy,
          }
        : {}),
      ...(player
        ? { originPlayerId: player.id, originPlayerName: player.name }
        : {}),
      troops,
    });
  });

  if (perf) recordScrapeTiming(startMs);
  return { native, support, supportDetails };
}

const BADGE_RED = "#c0392b";

function staleDotId(buttonId) {
  return `${buttonId}-stale-dot`;
}

// Last staleness setTownIndicatorState computed for the currently-active
// city. Needed because the Defense-tab button (and its dot) gets wiped and
// rebuilt by the game on every city switch/window reopen (see
// watchAndInject's comment) — a freshly built dot always starts hidden
// (buildIndexButtonStaleDot), and setTownIndicatorState may well have last
// run before that rebuild happened, so nothing else re-applies the current
// state to it. ensureButtonAt re-applies this value itself right after
// building, closing that gap.
let lastKnownIsStale = false;

// The last report time setTownIndicatorState was given, kept alongside it so
// the indicators can be re-rendered from scratch (dot + tooltip) when the
// gate below flips, without waiting for the next city switch to supply it
// again.
let lastKnownReportedAt = null;

// Every red "this city needs indexing" dot — the one on the town name tile,
// the one on the Defense-tab index button, and the ones in the town group
// list — only renders while the Administrator advisor is active, since
// flagging towns as needing attention is what that advisor is sold for (see
// setStalenessUiEnabled in index.js). Defaults to off: the gate fails closed,
// so nothing shows until the advisor has actually been confirmed active.
let staleIndicatorsEnabled = false;

// Flipping this re-renders the current city's indicators in place rather
// than waiting for the next staleness check, and tears down the town group
// list's dots on the way out — the staleness state itself is kept, so turning
// it back on restores what's already known.
export function setStaleIndicatorsEnabled(enabled) {
  if (enabled === staleIndicatorsEnabled) return;
  staleIndicatorsEnabled = enabled;

  applyTownIndicatorState();
  if (!enabled) clearStaleDots();
}

// Single source for what a "stale" dot looks like — every red dot in the
// script (town name tile, Defense-tab index button, per-row city list
// entries) is built from this, so they can never silently drift apart in
// size/color/shape again. Only position/display genuinely differ per call
// site (absolute overlay on a small icon vs. inline next to list text),
// which is exactly what extraStyle is for.
function buildStaleDotElement(extraStyle = []) {
  const dot = document.createElement("span");
  dot.style.cssText = [
    "width:7px",
    "height:7px",
    "border-radius:50%",
    `background:${BADGE_RED}`,
    "box-shadow:0 0 0 1px rgba(0,0,0,0.45)",
    "pointer-events:none",
    ...extraStyle,
  ].join(";");
  return dot;
}

// Positioned like the town tile's dot: top-right corner of just the icon
// (-2px offsets against a similarly-sized icon), not the whole button —
// buildButton appends this into the icon's own wrapper, not btn itself, so
// it tracks the icon regardless of the button's padding/label width. Hidden
// by default; setTownIndicatorState is what flips it, since that's already
// the single place staleness gets computed for the current city.
function buildIndexButtonStaleDot(buttonId) {
  const dot = buildStaleDotElement(["position:absolute", "top:-2px", "right:-2px", "display:none"]);
  dot.id = staleDotId(buttonId);
  return dot;
}

const DEFAULT_POSITION = ["top:2px", "right:2px"];

// Deliberately no disabled/dimmed state — the button always looks and
// stays clickable, even mid-request. What happens on those extra clicks
// (currently: just tallied, see withSpamGuard in index.js) is meant to
// power a small gamification hit later, not to punish the user for
// clicking — a greyed-out button would work against that.
const DEFAULT_BUTTON_BOX_SHADOW = "0 1px 4px rgba(0,0,0,0.4)";

function buildButton(id, onClick, positionStyle = DEFAULT_POSITION) {
  const btn = document.createElement("div");
  btn.id = id;
  btn.title = "Index Troops";
  btn.style.cssText = [
    "position:absolute",
    ...positionStyle,
    "z-index:1000",
    "display:flex",
    "align-items:center",
    "gap:6px",
    "padding:4px 10px 4px 4px",
    "cursor:pointer",
    `background:${PRIMARY_COLOR}`,
    `border:1px solid ${SECONDARY_COLOR}`,
    "border-radius:6px",
    `box-shadow:${DEFAULT_BUTTON_BOX_SHADOW}`,
    "transition:box-shadow 0.15s ease",
  ].join(";");

  // Own positioned wrapper (not btn itself) so the stale dot anchors to the
  // 18x18 icon's own corner regardless of the button's padding/label width
  // — see buildIndexButtonStaleDot.
  const iconWrap = document.createElement("span");
  iconWrap.style.cssText = "position:relative;display:block;width:18px;height:18px;";

  const icon = document.createElement("img");
  icon.src = logoIcon;
  icon.alt = "Index Troops";
  icon.style.cssText =
    "display:block;width:18px;height:18px;transition:transform 0.15s ease;";
  iconWrap.appendChild(icon);
  iconWrap.appendChild(buildIndexButtonStaleDot(id));
  btn.appendChild(iconWrap);

  const label = document.createElement("span");
  label.textContent = "Index";
  label.style.cssText = "color:#fff;font:600 12px sans-serif;white-space:nowrap;";
  btn.appendChild(label);

  btn.addEventListener("click", onClick);
  return btn;
}

const SUCCESS_FLASH_MS = 400;

// A brief glow + icon pulse on the button itself — right where the user's
// cursor already is — so a successful index gives instant confirmation
// without them having to look elsewhere for a toast or check the badge.
export function flashIndexButtonSuccess() {
  const btn = document.getElementById(DEFENSE_BUTTON_ID);
  if (!btn) return;

  const icon = btn.querySelector("img");

  btn.style.boxShadow = `0 0 10px 2px ${SECONDARY_COLOR}`;
  if (icon) icon.style.transform = "scale(1.3)";

  setTimeout(() => {
    btn.style.boxShadow = DEFAULT_BUTTON_BOX_SHADOW;
    if (icon) icon.style.transform = "scale(1)";
  }, SUCCESS_FLASH_MS);
}

// Spam-click mechanic: a "spam click" is a click the dedupe layer flagged
// as a duplicate (see registerSpamClick's caller in index.js) — clicking
// with nothing changed. Builds a 0-100 charge meter on the index button
// (scale/glow/color) that continuously decays back to baseline if clicks
// aren't fast enough to keep pace (~4/sec), and "pops" — a shake + a red
// shockwave ring, then a smooth afterglow back to normal — once full.
// Tuned via a standalone side-by-side demo before landing here; these
// constants match what was picked there.
const SPAM_METER_FILL_PER_CLICK = 100 / 6; // 6 clicks to pop
const SPAM_METER_DECAY_PER_SEC = 140;
const SPAM_METER_DECAY_DELAY_MS = 200;
const SPAM_METER_CLIMAX_LOCK_MS = 1000;
const POP_SHAKE_STYLE_ID = "gt-pop-shake-style";
const POP_SHAKE_CLASS = "gt-pop-shake";

// The icon's tightest clearance is the button's 4px top/bottom/left padding
// around the 18px icon (see buildButton) — the "Index" label sits further
// away across a 6px gap, so top/bottom/left is what growing past starts
// visibly bleeding out of first. Caps how far the icon can scale regardless
// of intensity/value.
const SPAM_MAX_ICON_SCALE = (18 + 4 + 4) / 18;

let spamIntensity = 0;
let spamLastClick = 0;
let spamDecayTimer = null;
let spamLocked = false;
let spamLockTimer = null;

function spamColorFor(value) {
  if (value < 60) return SECONDARY_COLOR;
  if (value < 90) return WARNING_YELLOW;
  return WARNING_RED;
}

function spamScale(value) {
  const scale = 1 + (value / 100) * (SPAM_MAX_ICON_SCALE - 1);
  return `scale(${scale.toFixed(3)})`;
}

// Color/glow only — safe to call at any time, including throughout a pop's
// afterglow, since nothing else ever touches border-color/box-shadow.
function applySpamColor(value) {
  const btn = document.getElementById(DEFENSE_BUTTON_ID);
  if (!btn) return;
  const color = spamColorFor(value);
  btn.style.borderColor = color;
  btn.style.boxShadow = `0 0 ${(4 + value * 0.26).toFixed(0)}px 1px ${color}`;
}

function applySpamVisual(value) {
  const btn = document.getElementById(DEFENSE_BUTTON_ID);
  if (!btn) return;
  const icon = btn.querySelector("img");
  // While the pop's CSS shake animation is active, it exclusively owns
  // `transform` for its own fixed duration — writing to it here too would
  // just get silently overridden until the animation ends. See spamPop:
  // the afterglow there only ever calls applySpamColor, never this, so
  // there's no point where two things are both trying to own transform.
  if (icon && !icon.classList.contains(POP_SHAKE_CLASS)) {
    icon.style.transform = spamScale(value);
  }
  applySpamColor(value);
}

function stopSpamDecay() {
  if (spamDecayTimer) {
    clearInterval(spamDecayTimer);
    spamDecayTimer = null;
  }
}

function startSpamDecay() {
  stopSpamDecay();
  spamDecayTimer = setInterval(() => {
    spamIntensity = Math.max(0, spamIntensity - SPAM_METER_DECAY_PER_SEC / 20);
    applySpamVisual(spamIntensity);
    if (spamIntensity <= 0) stopSpamDecay();
  }, 50);
}

// CSS keyframes can't be expressed via inline style attributes, so the pop
// shake needs an actual stylesheet — injected once, lazily, rather than as
// an unconditional module-load side effect. Peaks are derived from
// SPAM_MAX_ICON_SCALE so the shake never exceeds the same bound as the
// regular charge-up scaling.
function ensurePopShakeStyle() {
  if (document.getElementById(POP_SHAKE_STYLE_ID)) return;
  const peak = SPAM_MAX_ICON_SCALE;
  const mid = 1 + (peak - 1) * 0.65;
  const tail = 1 + (peak - 1) * 0.36;
  const style = document.createElement("style");
  style.id = POP_SHAKE_STYLE_ID;
  style.textContent = `
    @keyframes gtPopShake {
      0%   { transform: scale(1) rotate(0deg); }
      16%  { transform: scale(${peak.toFixed(3)}) rotate(-7deg); }
      38%  { transform: scale(${mid.toFixed(3)}) rotate(5deg); }
      62%  { transform: scale(${tail.toFixed(3)}) rotate(-2.5deg); }
      100% { transform: scale(1) rotate(0deg); }
    }
    .${POP_SHAKE_CLASS} {
      animation: gtPopShake 0.55s cubic-bezier(.25, .46, .45, .94);
    }
  `;
  document.head.appendChild(style);
}

function spamPop() {
  ensurePopShakeStyle();
  stopSpamDecay();
  spamIntensity = 0;

  spamLocked = true;
  clearTimeout(spamLockTimer);

  // The icon's scale is owned entirely by the shake animation below, start
  // to finish (it always ends at its own neutral scale(1) on its own fixed
  // 0.55s schedule) — the afterglow interval further down only ever fades
  // color/glow, so there's never a point where two things hand `transform`
  // back and forth and jump.
  applySpamColor(100);

  const btn = document.getElementById(DEFENSE_BUTTON_ID);
  const icon = btn?.querySelector("img");
  if (icon) {
    icon.classList.remove(POP_SHAKE_CLASS);
    void icon.offsetWidth; // restart the keyframe animation
    icon.classList.add(POP_SHAKE_CLASS);
    icon.addEventListener("animationend", () => icon.classList.remove(POP_SHAKE_CLASS), {
      once: true,
    });
  }

  const start = Date.now();
  spamDecayTimer = setInterval(() => {
    const remaining = Math.max(0, 1 - (Date.now() - start) / SPAM_METER_CLIMAX_LOCK_MS) * 100;
    applySpamColor(remaining);
    if (remaining <= 0) stopSpamDecay();
  }, 50);

  spamLockTimer = setTimeout(() => {
    spamLocked = false;
  }, SPAM_METER_CLIMAX_LOCK_MS);
}

// Called once per click the dedupe layer flags as a duplicate.
export function registerSpamClick() {
  if (spamLocked) return;
  stopSpamDecay();
  spamLastClick = Date.now();
  spamIntensity += SPAM_METER_FILL_PER_CLICK;
  if (spamIntensity >= 100) {
    spamPop();
    return;
  }
  applySpamVisual(spamIntensity);
  setTimeout(() => {
    if (spamLocked) return;
    if (Date.now() - spamLastClick >= SPAM_METER_DECAY_DELAY_MS) startSpamDecay();
  }, SPAM_METER_DECAY_DELAY_MS + 10);
}

// Called after a genuine (non-duplicate) successful index — that's not
// spamming, so any in-progress charge shouldn't carry over.
export function resetSpamMeter() {
  stopSpamDecay();
  clearTimeout(spamLockTimer);
  spamLocked = false;
  spamIntensity = 0;

  const btn = document.getElementById(DEFENSE_BUTTON_ID);
  if (!btn) return;
  btn.style.borderColor = SECONDARY_COLOR;
  btn.style.boxShadow = DEFAULT_BUTTON_BOX_SHADOW;
  const icon = btn.querySelector("img");
  if (icon) {
    icon.classList.remove(POP_SHAKE_CLASS);
    icon.style.transform = "";
  }
}

// #defense_header sits inside a dialog (#place_defense) whose total height
// Grepolis fixes via .game_list's inline min/max-height — growing the
// header to fit our button pushes .game_list and the "Return all units"
// footer below it down by the same amount, cutting the footer off past the
// dialog's visible bounds. Shrinking .game_list's height by exactly what
// the header grew keeps the total the same as it was unmodified.
function compensateSiblingListHeight(headerEl, growthPx) {
  if (!(growthPx > 0)) return;

  const list = headerEl.parentElement?.querySelector(".game_list");
  if (!list) return;

  const shrink = (styleValue) => {
    const px = parseFloat(styleValue);
    return Number.isFinite(px) ? `${px - growthPx}px` : styleValue;
  };

  if (list.style.minHeight) list.style.minHeight = shrink(list.style.minHeight);
  if (list.style.maxHeight) list.style.maxHeight = shrink(list.style.maxHeight);
}

function ensureButtonAt(selector, buttonId, onClick, options = {}) {
  const container = document.querySelector(selector);
  if (!container || container.querySelector(`#${buttonId}`)) return;

  if (!container.style.position) {
    container.style.position = "relative";
  }
  if (options.minHeight) {
    // Measured before/after (not assumed) since min-height only grows the
    // element if it's actually taller than the natural content — this way
    // the compensation is exactly right regardless of the header's real
    // native size, which isn't something we can see from here.
    const before = container.getBoundingClientRect().height;
    container.style.minHeight = options.minHeight;
    const after = container.getBoundingClientRect().height;
    compensateSiblingListHeight(container, after - before);
  }
  if (options.centerContent) {
    container.style.display = "flex";
    container.style.alignItems = "center";
  }
  container.appendChild(buildButton(buttonId, onClick, options.positionStyle));

  const dot = document.getElementById(staleDotId(buttonId));
  if (dot) {
    dot.style.display =
      staleIndicatorsEnabled && lastKnownIsStale ? "block" : "none";
  }
}

// Both target elements get re-rendered by the game (city switch for the units
// box, window reopen for the defense header), wiping our button along with
// them. Watching and re-injecting is more resilient than inject-on-load.
function watchAndInject(selector, buttonId, onClick, options) {
  const run = () => ensureButtonAt(selector, buttonId, onClick, options);
  run();
  const observer = createCoalescedObserver(run);
  observer.observe(document.body, { childList: true, subtree: true });
  return observer;
}

// Only appears while the Agora Defense tab is open — matches where
// readCityDefenseBreakdown can actually read data from.
export function watchDefenseHeader(onClick) {
  return watchAndInject(DEFENSE_HEADER_SELECTOR, DEFENSE_BUTTON_ID, onClick, {
    minHeight: "32px",
    centerContent: true,
    positionStyle: ["top:50%", "right:10px", "transform:translateY(-50%)"],
  });
}

const TOWN_INDICATOR_ID = "gt-town-indicator";
const TOWN_INDICATOR_DOT_ID = `${TOWN_INDICATOR_ID}-dot`;
// __STALE_AFTER_DAYS__ injected at build time from config.cjs, see build.cjs
const STALE_THRESHOLD_MS = __STALE_AFTER_DAYS__ * 24 * 60 * 60 * 1000;

// Grepolis's own timestamps in-game are server-time, but there's no single
// server time here — always New York, regardless of viewer's local zone,
// so the value means the same thing to everyone reading it.
function formatNewYorkTimestamp(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("hour")}:${get("minute")}:${get("second")} ${get("day")}/${get("month")}/${get("year")}`;
}

function buildTownIndicator() {
  const wrap = document.createElement("span");
  wrap.id = TOWN_INDICATOR_ID;
  wrap.style.cssText = [
    "position:relative",
    "display:inline-flex",
    "align-items:center",
    "justify-content:center",
    "width:15px",
    "height:15px",
    "margin-right:4px",
    "vertical-align:middle",
  ].join(";");

  // wrap keeps its explicit 15x15 box regardless, so hiding the icon still
  // leaves the dot (absolutely positioned against wrap, not the icon) in
  // its usual spot next to the city title.
  const icon = document.createElement("img");
  icon.src = logoIcon;
  icon.alt = "GT Magic Eye";
  icon.style.cssText = [
    `display:${FEATURE_FLAGS.showTownIcon ? "block" : "none"}`,
    "width:14px",
    "height:14px",
    "pointer-events:none",
  ].join(";");
  wrap.appendChild(icon);

  const dot = buildStaleDotElement(["position:absolute", "top:-2px", "right:-2px", "display:none"]);
  dot.id = TOWN_INDICATOR_DOT_ID;
  wrap.appendChild(dot);

  return wrap;
}

// .town_name sits inside .caption, which centers its (normally single)
// child — so rather than touch .caption's own layout (which broke that
// centering: .caption's centering turned out to depend on styling we can't
// see/preserve from here), .town_name is moved inside a wrapper alongside
// the icon. .caption still has exactly one child, just a wider one, so
// whatever centers it keeps centering — and the icon + name now move as a
// single unit since they're both inside that one child.
//
// .town_name_area is part of the persistent top toolbar (see
// readCurrentCityName above) rather than something the game
// destroys/recreates on city switch, so a one-time idempotent insert is
// enough — no watchAndInject-style resilience needed here.
export function injectTownIndicator() {
  if (document.getElementById(TOWN_INDICATOR_ID)) return;

  const nameEl = document.querySelector(TOWN_NAME_SELECTOR);
  if (!nameEl || !nameEl.parentElement) return;

  const group = document.createElement("span");
  group.style.cssText = "display:inline-flex;align-items:center;";

  nameEl.parentElement.insertBefore(group, nameEl);
  group.appendChild(buildTownIndicator());
  group.appendChild(nameEl);
}

// Updates every "is this city stale" indicator for the currently-active city
// in place: the town name tile's dot, plus the Defense-tab index button's
// dot (both only ever reflect window.Game.townId, the same city this is
// always called for — see markCityFresh/refreshTownIndicator in index.js).
// Red dot when the last report is more than STALE_THRESHOLD_MS old (or there
// isn't one), plus a hover tooltip with the exact timestamp on the town
// tile. lastReportedAt is a Date, or null if the city has never been
// indexed. Returns the computed isStale so callers (e.g. the stale-city
// tally) can reuse it instead of duplicating the threshold logic.
export function setTownIndicatorState(lastReportedAt) {
  const isStale =
    !lastReportedAt ||
    Date.now() - lastReportedAt.getTime() > STALE_THRESHOLD_MS;
  lastKnownIsStale = isStale;
  lastKnownReportedAt = lastReportedAt;

  applyTownIndicatorState();

  return isStale;
}

// Renders the current city's indicators from the last known staleness state.
// Split out of setTownIndicatorState so setStaleIndicatorsEnabled can re-run
// just the rendering. The "Index needed!" tooltip prefix is gated the same
// way as the dot — it's the same warning in words, so suppressing one and
// keeping the other would just move the indicator rather than remove it. The
// plain "Last indexed" tooltip isn't gated: it describes only the city
// already on screen, which is the indexing feature itself.
function applyTownIndicatorState() {
  const showStale = staleIndicatorsEnabled && lastKnownIsStale;

  const wrap = document.getElementById(TOWN_INDICATOR_ID);
  if (wrap) {
    const dot = document.getElementById(TOWN_INDICATOR_DOT_ID);
    if (dot) dot.style.display = showStale ? "block" : "none";

    const baseTitle = lastKnownReportedAt
      ? `Last indexed: ${formatNewYorkTimestamp(lastKnownReportedAt)} (server time)`
      : "Never indexed";
    wrap.title = showStale ? `Index needed! ${baseTitle}` : baseTitle;
  }

  const buttonDot = document.getElementById(staleDotId(DEFENSE_BUTTON_ID));
  if (buttonDot) buttonDot.style.display = showStale ? "block" : "none";
}

// .town_name's text is swapped out (not just mutated) whenever the game
// switches the displayed city, so childList+characterData on it is a
// reliable "city changed" signal without watching the whole, noisier
// .town_name_area subtree (culture counters, cast powers list, etc. also
// live in there and mutate on their own).
export function watchTownName(onChange) {
  const target = document.querySelector(TOWN_NAME_SELECTOR);
  if (!target) return null;

  const observer = new MutationObserver(() => onChange());
  observer.observe(target, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  return observer;
}

const TOWN_GROUPS_LIST_SELECTOR = "#town_groups_list";
const TOWN_GROUP_ITEM_SELECTOR = ".town_group_town[data-townid]";
const STALE_DOT_CLASS = "gt-stale-dot";

function buildStaleDot() {
  const dot = buildStaleDotElement(["display:inline-block", "margin-left:4px", "vertical-align:middle"]);
  dot.className = STALE_DOT_CLASS;
  dot.title = "Index needed!";
  return dot;
}

// The same city can appear multiple times in this list (once under "All",
// once per custom group it's also in) — each occurrence is checked and
// stamped independently. This is watched by a MutationObserver on
// document.body below, so it must actually diff (only touch the DOM when
// an item's dot state is wrong) rather than unconditionally clear and
// redraw every time: adding/removing nodes is itself a mutation, and an
// unconditional redraw on every call would re-trigger that same observer
// forever — a self-feeding loop that pegs the page (this is what caused
// the whole game to hang).
function stampStaleDots(isStale) {
  const list = document.querySelector(TOWN_GROUPS_LIST_SELECTOR);
  if (!list) return;

  list.querySelectorAll(TOWN_GROUP_ITEM_SELECTOR).forEach((item) => {
    const cityId = parseInt(item.getAttribute("data-townid") || "", 10);
    const nameEl = item.querySelector(".town_name");
    if (!Number.isFinite(cityId) || !nameEl) return;

    const existingDot = item.querySelector(`.${STALE_DOT_CLASS}`);
    const shouldShowDot = isStale(cityId);

    if (shouldShowDot && !existingDot) {
      nameEl.after(buildStaleDot());
    } else if (!shouldShowDot && existingDot) {
      existingDot.remove();
    }
  });
}

// Drops every dot this module stamped into the town group list, for when
// the feature is switched off mid-session (advisor expired) — the dots are
// the only users of STALE_DOT_CLASS, so this can't catch the town tile's or
// the index button's dot, which are addressed by id and handled by
// applyTownIndicatorState instead. Not exported: setStaleIndicatorsEnabled
// is the one entry point for turning the indicators off.
function clearStaleDots() {
  document
    .querySelectorAll(`.${STALE_DOT_CLASS}`)
    .forEach((dot) => dot.remove());
}

// isStale(cityId) -> boolean, supplied by the caller since staleness state
// lives outside this module. The dropdown's DOM is rebuilt/repositioned
// often (dragging towns between groups, expanding/collapsing groups), same
// as #defense_header, so this uses the same broad watch-and-restamp
// approach as watchAndInject rather than a single one-shot check.
export function watchTownGroupsList(isStale) {
  const run = () => stampStaleDots(isStale);
  run();
  const observer = createCoalescedObserver(run);
  observer.observe(document.body, { childList: true, subtree: true });
  return observer;
}
