import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { describe, it, expect, afterAll } from "vitest";
import { CURRENT_POLICY_VERSION, REPORT_RETENTION_DAYS } from "../../shared/policy.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const DIST_DIR = path.join(REPO_ROOT, "dist");
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));

function runNode(script, args = [], extraEnv = {}) {
  execFileSync(process.execPath, [path.join(REPO_ROOT, script), ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...extraEnv },
    stdio: "pipe",
  });
}

function stripLeadingBlockComments(code) {
  return code.replace(/^(\s*\/\*[\s\S]*?\*\/\s*)+/, "");
}

describe("build artifacts, target URL isolation & privacy policy parity", () => {
  afterAll(() => {
    // Always leave dist/ with a clean plain production build + shells + privacy HTML
    runNode("build.cjs");
    runNode("build-shell.cjs");
    runNode("build-privacy.cjs");
  });

  it("production build embeds prod API URL, zero local/RFC1918 IPs, and fits plain bundle budget", () => {
    runNode("build.cjs", [], { DEPLOY_TARGET: "" });
    const bundlePath = path.join(DIST_DIR, "grass-touchers.js");
    const code = fs.readFileSync(bundlePath, "utf8");
    const sizeBytes = Buffer.byteLength(code, "utf8");

    expect(code).toContain("https://magiceye.grasstouchers.gg");
    expect(code).not.toMatch(/https?:\/\/(localhost|127\.0\.0\.1)/i);
    expect(code).not.toMatch(
      /https?:\/\/(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)/,
    );
    expect(() => new vm.Script(code)).not.toThrow();
    // Hard fail threshold from docs/perf/PERFORMANCE_BUDGETS.md is 180 KB
    expect(sizeBytes).toBeLessThanOrEqual(180 * 1024);
  });

  it("staging build embeds staging URL and zero prod API URLs in code body", () => {
    runNode("build.cjs", [], { DEPLOY_TARGET: "staging" });
    const code = fs.readFileSync(path.join(DIST_DIR, "grass-touchers.js"), "utf8");
    const bodyWithoutBanner = stripLeadingBlockComments(code);

    expect(bodyWithoutBanner).toContain("grass-touchers-staging");
    expect(bodyWithoutBanner).not.toContain('"https://magiceye.grasstouchers.gg"');
    expect(bodyWithoutBanner).not.toContain("'https://magiceye.grasstouchers.gg'");
  });

  it("obfuscated build produces valid ES2020 JS within the 250 KB budget", () => {
    runNode("build.cjs", ["--obfuscate"], { DEPLOY_TARGET: "" });
    const code = fs.readFileSync(path.join(DIST_DIR, "grass-touchers.js"), "utf8");
    const sizeBytes = Buffer.byteLength(code, "utf8");

    expect(() => new vm.Script(code)).not.toThrow();
    expect(sizeBytes).toBeLessThanOrEqual(250 * 1024);
  });

  it("Tampermonkey shell headers match package.json version and target updateURL rules", () => {
    runNode("build-shell.cjs");

    const prodShell = fs.readFileSync(path.join(DIST_DIR, "grass-touchers.user.js"), "utf8");
    const devShell = fs.readFileSync(path.join(DIST_DIR, "grass-touchers.dev.user.js"), "utf8");
    const stagingShell = fs.readFileSync(
      path.join(DIST_DIR, "grass-touchers.staging.user.js"),
      "utf8",
    );

    for (const shell of [prodShell, devShell, stagingShell]) {
      expect(shell).toContain("// ==UserScript==");
      expect(shell).toContain("// ==/UserScript==");
      expect(shell).toMatch(new RegExp(`// @version\\s+${PKG.version.replace(/\./g, "\\.")}`));
      expect(shell).toMatch(/\/\/ @include\s+https:\/\/\*\.grepolis\.com\/game\/\*/);
      expect(shell).toMatch(/\/\/ @grant\s+none/);
    }

    expect(prodShell).toContain(
      "// @updateURL    https://magiceye.grasstouchers.gg/grass-touchers.user.js",
    );
    expect(prodShell).toContain(
      "// @downloadURL  https://magiceye.grasstouchers.gg/grass-touchers.user.js",
    );
    expect(devShell).not.toContain("@updateURL");
    expect(devShell).not.toContain("@downloadURL");
    expect(stagingShell).not.toContain("@updateURL");
    expect(stagingShell).not.toContain("@downloadURL");
  });

  it("server/public/privacy.html is in sync with PRIVACY.md and shared/policy.js constants", () => {
    const privacyHtmlPath = path.join(REPO_ROOT, "server", "public", "privacy.html");
    const existingHtml = fs.readFileSync(privacyHtmlPath, "utf8");

    runNode("build-privacy.cjs");
    const freshlyBuiltHtml = fs.readFileSync(privacyHtmlPath, "utf8");

    expect(existingHtml.length).toBeGreaterThan(500);
    expect(existingHtml).toBe(freshlyBuiltHtml);
    expect(existingHtml).toContain(CURRENT_POLICY_VERSION);
    expect(existingHtml).toContain(String(REPORT_RETENTION_DAYS));
  });
});
