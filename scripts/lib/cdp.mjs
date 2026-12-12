import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const ACTIVE_CHILDREN = new Set();
const TEMP_DIRS = new Set();

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseRevisionSuffix(name) {
  const m = name.match(/-(\d+)$/);
  return m ? Number(m[1]) : 0;
}

function findBestPlaywrightChromium(cacheDir) {
  if (!cacheDir || !fs.existsSync(cacheDir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const rev = parseRevisionSuffix(entry.name);
    if (entry.name.startsWith("chromium-")) {
      for (const rel of [
        path.join("chrome-linux", "chrome"),
        path.join("chrome-linux64", "chrome"),
      ]) {
        const full = path.join(cacheDir, entry.name, rel);
        if (isExecutableFile(full)) {
          candidates.push({ path: full, rev, isFull: 1 });
          break;
        }
      }
    } else if (entry.name.startsWith("chromium_headless_shell-")) {
      for (const rel of [
        path.join("chrome-headless-shell-linux64", "chrome-headless-shell"),
        path.join("chrome-linux", "headless_shell"),
      ]) {
        const full = path.join(cacheDir, entry.name, rel);
        if (isExecutableFile(full)) {
          candidates.push({ path: full, rev, isFull: 0 });
          break;
        }
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.rev - a.rev || b.isFull - a.isFull);
  return candidates[0].path;
}

function findInPath(binaryNames) {
  const searchDirs = [
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean),
    "/usr/bin",
    "/usr/local/bin",
    "/snap/bin",
  ];
  const seen = new Set();
  for (const name of binaryNames) {
    for (const dir of searchDirs) {
      const candidate = path.join(dir, name);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export function discoverChromium(explicitPath = null) {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!isExecutableFile(resolved)) {
      throw new Error(`--chrome binary not found or not executable: ${resolved}`);
    }
    return resolved;
  }

  if (process.env.CHROME_PATH) {
    const envPath = path.resolve(process.env.CHROME_PATH);
    if (isExecutableFile(envPath)) return envPath;
  }

  const playwrightDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH || null,
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ].filter(Boolean);

  for (const cacheDir of [...new Set(playwrightDirs)]) {
    const best = findBestPlaywrightChromium(cacheDir);
    if (best) return best;
  }

  const systemBin = findInPath([
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ]);
  if (systemBin) return systemBin;

  throw new Error(
    "Could not find a Chromium/Chrome executable. Pass --chrome <path> or set CHROME_PATH.",
  );
}

async function killChildCleanly(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    ACTIVE_CHILDREN.delete(child);
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      ACTIVE_CHILDREN.delete(child);
      resolve();
    };
    child.once("exit", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill("SIGKILL");
      } catch {
        // ignore
      }
      setTimeout(finish, 200);
    }, 1500);
    timer.unref?.();
  });
}

function removeDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // ignore cleanup failures
  } finally {
    TEMP_DIRS.delete(dirPath);
  }
}

process.on("exit", () => {
  for (const child of ACTIVE_CHILDREN) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
  for (const dir of TEMP_DIRS) {
    removeDirSafe(dir);
  }
});

export class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      const onOpen = () => {
        ws.removeEventListener("error", onError);
        resolve();
      };
      const onError = (ev) => {
        reject(new Error(`CDP WebSocket error: ${ev?.message || "connection failed"}`));
      };

      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError, { once: true });
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
            } else {
              entry.resolve(msg.result);
            }
          }
          return;
        }
        if (msg.method) {
          const handlers = this.listeners.get(msg.method);
          if (handlers) {
            for (const fn of [...handlers]) {
              fn(msg.params || {}, msg.sessionId || null);
            }
          }
        }
      });
      ws.addEventListener("close", () => {
        for (const [, entry] of this.pending) {
          entry.reject(new Error(`CDP closed before ${entry.method} completed`));
        }
        this.pending.clear();
      });
    });
  }

  on(method, handler) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  send(method, params = {}, sessionId = null) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

export async function launchChromium({ chromePath = null, viewport = { width: 1440, height: 900 } } = {}) {
  const binary = discoverChromium(chromePath);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gtme-chrome-"));
  TEMP_DIRS.add(userDataDir);

  const isHeadlessShell = path.basename(binary).includes("headless");
  const args = [
    ...(isHeadlessShell ? ["--headless"] : ["--headless=new"]),
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    `--window-size=${viewport.width},${viewport.height}`,
    "about:blank",
  ];

  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
  ACTIVE_CHILDREN.add(child);

  const wsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = "";
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chromium DevTools endpoint. Stderr:\n${stderrBuf}`));
    }, 15_000);

    const onData = (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timeout);
        child.stderr.off("data", onData);
        resolve(m[1]);
      }
    };
    child.stderr.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Chromium exited early with code ${code}. Stderr:\n${stderrBuf}`));
    });
  });

  const cdp = new CdpClient(wsUrl);
  await cdp.connect();

  return {
    cdp,
    binary,
    async newPage({ width = viewport.width, height = viewport.height, url = "about:blank" } = {}) {
      const { targetId } = await cdp.send("Target.createTarget", { url });
      const { sessionId } = await cdp.send("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Runtime.enable", {}, sessionId);
      await cdp.send("Network.enable", {}, sessionId);
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width, height, deviceScaleFactor: 1, mobile: width < 600 },
        sessionId,
      );
      return {
        targetId,
        sessionId,
        async evaluate(expression, { awaitPromise = true } = {}) {
          const res = await cdp.send(
            "Runtime.evaluate",
            { expression, returnByValue: true, awaitPromise },
            sessionId,
          );
          if (res.exceptionDetails) {
            const detail =
              res.exceptionDetails.exception?.description ||
              res.exceptionDetails.text ||
              "Runtime.evaluate failed";
            throw new Error(detail);
          }
          return res.result?.value;
        },
        async navigate(targetUrl) {
          const loaded = new Promise((resolve) => {
            const off = cdp.on("Page.loadEventFired", (_p, sid) => {
              if (sid === sessionId) {
                off();
                resolve();
              }
            });
          });
          await cdp.send("Page.navigate", { url: targetUrl }, sessionId);
          await loaded;
        },
        async screenshot(filePath) {
          const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          fs.writeFileSync(filePath, Buffer.from(data, "base64"));
        },
        async close() {
          try {
            await cdp.send("Target.closeTarget", { targetId });
          } catch {
            // ignore already closed target
          }
        },
      };
    },
    async close() {
      cdp.close();
      await killChildCleanly(child);
      removeDirSafe(userDataDir);
    },
  };
}

/**
 * Installs a CDP Fetch bridge on a page session so that:
 *  - https://us145.grepolis.com/game/index serves `mockHtml`
 *  - https://magiceye.grasstouchers.gg/* proxies live requests to `localApiOrigin`
 *    (preserving method, Origin, Authorization, Content-Type, body, and real Express responses)
 */
export async function attachGrepolisNetworkBridge({
  cdp,
  sessionId,
  localApiOrigin,
  mockHtml,
  onHttpResponse = null,
}) {
  await cdp.send(
    "Fetch.enable",
    {
      patterns: [
        { urlPattern: "https://us145.grepolis.com/*" },
        { urlPattern: "https://magiceye.grasstouchers.gg/*" },
      ],
    },
    sessionId,
  );

  return cdp.on("Fetch.requestPaused", async (params, sid) => {
    if (sid !== sessionId) return;
    const { requestId, request } = params;
    try {
      if (request.url.startsWith("https://us145.grepolis.com/")) {
        const body = Buffer.from(mockHtml, "utf8").toString("base64");
        await cdp.send(
          "Fetch.fulfillRequest",
          {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
            body,
          },
          sessionId,
        );
        return;
      }

      if (request.url.startsWith("https://magiceye.grasstouchers.gg/")) {
        const parsed = new URL(request.url);
        const targetUrl = `${localApiOrigin}${parsed.pathname}${parsed.search}`;
        /** @type {Record<string, string>} */
        const forwardHeaders = {};
        for (const [k, v] of Object.entries(request.headers || {})) {
          if (k.toLowerCase() === "host") continue;
          forwardHeaders[k] = String(v);
        }

        const res = await fetch(targetUrl, {
          method: request.method,
          headers: forwardHeaders,
          body:
            request.method !== "GET" && request.method !== "HEAD" && request.postData !== undefined
              ? request.postData
              : undefined,
        });

        const rawBytes = Buffer.from(await res.arrayBuffer());
        const responseHeaders = [];
        res.headers.forEach((value, name) => {
          if (name.toLowerCase() === "transfer-encoding") return;
          responseHeaders.push({ name, value });
        });

        if (onHttpResponse) {
          onHttpResponse({ url: request.url, method: request.method, status: res.status });
        }

        await cdp.send(
          "Fetch.fulfillRequest",
          {
            requestId,
            responseCode: res.status,
            responseHeaders,
            body: rawBytes.toString("base64"),
          },
          sessionId,
        );
        return;
      }

      await cdp.send("Fetch.continueRequest", { requestId }, sessionId);
    } catch (_err) {
      try {
        await cdp.send("Fetch.failRequest", { requestId, errorReason: "Failed" }, sessionId);
      } catch {
        // ignore if page already closed
      }
    }
  });
}

export async function waitForCondition(fn, { timeoutMs = 10_000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}${lastError ? ` (last error: ${lastError.message})` : ""}`,
  );
}
