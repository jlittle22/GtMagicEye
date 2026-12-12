// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeEach } from "vitest";
import {
  readCurrentCityTroops,
  readCurrentCityName,
  readCityDefenseBreakdown,
  decodeHashPayload,
  injectTownIndicator,
  setTownIndicatorState,
  setStaleIndicatorsEnabled,
  watchTownGroupsList,
} from "../../src/ui/troopIndexer.js";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "../fixtures");
const unitsBoxHtml = fs.readFileSync(
  path.join(FIXTURES_DIR, "grepolis-units-box.html"),
  "utf8",
);
const agoraDefenseHtml = fs.readFileSync(
  path.join(FIXTURES_DIR, "grepolis-agora-defense.html"),
  "utf8",
);

describe("src/ui/troopIndexer", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    setStaleIndicatorsEnabled(false);
  });

  it("parses native troop counts from .nui_units_box and city name from .town_name_area", () => {
    document.body.innerHTML = unitsBoxHtml;

    expect(readCurrentCityTroops()).toEqual({
      sword: 120,
      archer: 85,
      bireme: 40,
    });
    expect(readCurrentCityName()).toBe("01. Thermopylae");
  });

  it("returns null when .nui_units_box or #place_defense are absent", () => {
    expect(readCurrentCityTroops()).toBeNull();
    expect(readCityDefenseBreakdown()).toBeNull();
  });

  it("decodes valid base64 hash payloads and returns null for malformed/non-JSON inputs", () => {
    const encoded = `#${btoa(JSON.stringify({ id: 1661, ix: 449, iy: 514, name: "Athens" }))}`;
    expect(decodeHashPayload(encoded)).toEqual({
      id: 1661,
      ix: 449,
      iy: 514,
      name: "Athens",
    });

    expect(decodeHashPayload(null)).toBeNull();
    expect(decodeHashPayload("")).toBeNull();
    expect(decodeHashPayload("no-hash")).toBeNull();
    expect(decodeHashPayload("#!!!invalid-base64!!!")).toBeNull();
    expect(decodeHashPayload(`#${btoa("not-json")}`)).toBeNull();
  });

  it("parses Agora Defense breakdown, ignores #support_units merged row, and handles broken hashes", () => {
    document.body.innerHTML = agoraDefenseHtml;

    const breakdown = readCityDefenseBreakdown();
    expect(breakdown).not.toBeNull();
    expect(breakdown.native).toEqual({
      sword: 120,
      archer: 85,
    });
    expect(breakdown.support).toEqual({
      bireme: 40,
      sword: 30,
      pegasus: 10,
      hoplite: 5,
    });
    expect(breakdown.supportDetails).toEqual([
      {
        supportId: 77001,
        originTownId: 1661,
        originTownName: "Integrated Circuit",
        originX: 449,
        originY: 514,
        originPlayerId: 5001,
        originPlayerName: "AllyOne",
        troops: { bireme: 25, sword: 30 },
      },
      {
        supportId: 77002,
        originTownId: 2202,
        originTownName: "Shield Wall",
        originX: 452,
        originY: 519,
        originPlayerId: 5002,
        originPlayerName: "AllyTwo",
        troops: { bireme: 15, pegasus: 10 },
      },
      {
        troops: { hoplite: 5 },
      },
    ]);
  });

  it("suppresses stale dots and 'Index needed!' tooltip when staleIndicatorsEnabled is false, and clears dots on disable", () => {
    document.body.innerHTML = unitsBoxHtml;
    injectTownIndicator();

    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const isStale = setTownIndicatorState(oldDate);
    expect(isStale).toBe(true);

    const wrap = document.getElementById("gt-town-indicator");
    const dot = document.getElementById("gt-town-indicator-dot");

    // Disabled by default (fail-closed)
    expect(dot.style.display).toBe("none");
    expect(wrap.title).toContain("Last indexed:");
    expect(wrap.title).not.toContain("Index needed!");

    // Enable -> dot and tooltip prefix appear; town group list gets stamped
    setStaleIndicatorsEnabled(true);
    expect(dot.style.display).toBe("block");
    expect(wrap.title).toContain("Index needed!");

    const obs = watchTownGroupsList((id) => id === 101);
    expect(document.querySelectorAll(".gt-stale-dot")).toHaveLength(2);

    // Disable -> town tile dot hides, tooltip drops prefix, and all town-group dots are removed
    setStaleIndicatorsEnabled(false);
    obs.disconnect();
    expect(dot.style.display).toBe("none");
    expect(wrap.title).not.toContain("Index needed!");
    expect(document.querySelectorAll(".gt-stale-dot")).toHaveLength(0);
  });

  it("coalesces bursty MutationObserver callbacks into a single flush per frame", async () => {
    document.body.innerHTML = unitsBoxHtml;
    window.__GTME_PERF__ = true;

    const obs = watchTownGroupsList((id) => id === 101);
    // Emit 25 rapid DOM mutations inside body
    for (let i = 0; i < 25; i++) {
      const node = document.createElement("span");
      node.textContent = String(i);
      document.body.appendChild(node);
    }

    // Allow rAF / microtask flush
    await new Promise((resolve) => setTimeout(resolve, 40));
    obs.disconnect();

    const perf = /** @type {any} */ (window.__GTME_PERF__);
    expect(perf.observerCallbacks).toBeGreaterThanOrEqual(1);
    expect(perf.observerFlushes).toBeLessThanOrEqual(2);
    delete window.__GTME_PERF__;
  });
});
