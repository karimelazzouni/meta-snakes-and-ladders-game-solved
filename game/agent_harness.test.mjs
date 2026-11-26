/*
 * Offline tests for ./agent_harness.mjs browser-launch helpers — no browser,
 * no model API. Run: node game/agent_harness.test.mjs
 *
 * Covers the browser-flexibility contract:
 *   - explicit BROWSER_BINARY is honoured (any Chromium, e.g. stock Edge),
 *   - Safari is classified and never launched as a CDP browser,
 *   - the default is always Google Chrome, launched with a CDP debug port.
 */
import assert from "node:assert/strict";

import {
  browserKind,
  buildBrowserArgs,
  defaultChromeCandidates,
  resolveBrowserBinary,
} from "./agent_harness.mjs";

// 1) macOS default is the installed Google Chrome bundle.
{
  assert.deepEqual(defaultChromeCandidates("darwin"), [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ]);
  console.log("ok - defaultChromeCandidates(darwin) is the Chrome bundle");
}

// 2) Linux/Unix defaults are absolute Chrome/Chromium paths.
{
  const candidates = defaultChromeCandidates("linux");
  assert.ok(candidates.length > 0);
  for (const c of candidates) assert.ok(c.startsWith("/"), `expected absolute path, got: ${c}`);
  console.log("ok - defaultChromeCandidates(linux) are absolute paths");
}

// 3) No BROWSER_BINARY: use the installed default Google Chrome.
{
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const res = resolveBrowserBinary({
    env: {},
    exists: (p) => p === chrome,
    platform: "darwin",
  });
  assert.equal(res.binary, chrome);
  assert.match(res.source, /default Google Chrome/);
  console.log("ok - resolveBrowserBinary defaults to installed Google Chrome");
}

// 4) Explicit BROWSER_BINARY is honoured — including stock Edge.
{
  const edge = "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe";
  const res = resolveBrowserBinary({
    env: { BROWSER_BINARY: edge },
    exists: (p) => p === edge,
    platform: "win32",
  });
  assert.equal(res.binary, edge);
  assert.equal(res.kind, "chromium");
  console.log("ok - resolveBrowserBinary honours stock Edge via BROWSER_BINARY");
}

// 5) Missing BROWSER_BINARY falls back to default Google Chrome with a warning.
{
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const res = resolveBrowserBinary({
    env: { BROWSER_BINARY: "/no/such/browser" },
    exists: (p) => p === chrome,
    platform: "darwin",
  });
  assert.equal(res.binary, chrome);
  assert.match(res.source, /default Google Chrome/);
  console.log("ok - resolveBrowserBinary falls back to Chrome when BROWSER_BINARY is missing");
}

// 6) Safari is classified, never launched as a CDP/Chromium browser.
{
  assert.equal(browserKind("/Applications/Safari.app/Contents/MacOS/Safari"), "safari");
  assert.equal(browserKind("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"), "chromium");
  assert.equal(browserKind("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"), "chromium");
  console.log("ok - browserKind separates Safari from Chromium browsers");
}

// 7) Default launch always opens the CDP debug port (even with no BROWSER_BINARY).
{
  const args = buildBrowserArgs({
    port: 9222,
    profileDir: "/tmp/profile",
    gameUrl: "file:///game/index.html",
  });
  assert.ok(args.includes("--remote-debugging-port=9222"), `debug port missing: ${args}`);
  assert.ok(args.includes("file:///game/index.html"));
  console.log("ok - buildBrowserArgs always opens the CDP debug port");
}

console.log("\nAll agent_harness tests passed.");
