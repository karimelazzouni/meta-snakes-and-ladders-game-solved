#!/usr/bin/env node
/*
 * Plays the Snakes & Ladders game (./index.html) automatically, using only
 * Node >= 22 built-ins (global fetch + WebSocket) and the Chrome DevTools
 * Protocol — no npm deps.
 *
 * If a Chrome instance is already running with --remote-debugging-port=9222,
 * this script attaches to it. Otherwise it starts one itself: the browser
 * binary comes from BROWSER_BINARY in the project-root ../.env, falling back
 * to the installed Google Chrome, with a throwaway profile and the game
 * loaded. A Chrome it started is closed (and its profile deleted) when the
 * game ends, unless --keep-open is passed; a Chrome it merely attached to is
 * left running.
 *
 * Usage: node game/play.mjs [maxMoves] [--keep-open]
 */
"use strict";

import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, basename } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const GAME_URL = "file://" + join(HERE, "index.html");
const DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const PORT = 9222;
const KEEP_OPEN = process.argv.includes("--keep-open");
const positional = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const MAX_MOVES = Number(positional[0] || 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadRootEnv() {
  const envPath = join(HERE, "..", ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

function resolveBrowserBinary() {
  const configured = (process.env.BROWSER_BINARY || "").trim();
  if (configured) {
    const candidates = configured.endsWith(".app")
      ? [join(configured, "Contents", "MacOS", basename(configured, ".app")), configured]
      : [configured];
    for (const c of candidates) if (existsSync(c)) return c;
    console.warn(`BROWSER_BINARY (${configured}) not found — falling back to installed Google Chrome.`);
  }
  return DEFAULT_CHROME;
}

async function cdpReachable() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
    return res.ok;
  } catch { return false; }
}

/** Attach if a debug Chrome is up; otherwise launch one and load the game. */
async function ensureChrome() {
  if (await cdpReachable()) {
    console.log(`attaching to Chrome already running on debug port ${PORT}`);
    return { started: null };
  }
  loadRootEnv();
  const binary = resolveBrowserBinary();
  const profileDir = `/tmp/sl-chrome-profile-${process.pid}`;
  rmSync(profileDir, { recursive: true, force: true });
  console.log(`no Chrome on debug port ${PORT} — launching ${binary}`);
  const proc = spawn(binary, [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${PORT}`,
    "--no-first-run",
    "--no-default-browser-check",
    GAME_URL,
  ], { stdio: "ignore" });
  let spawnError = null;
  proc.on("error", (e) => { spawnError = e; });
  const deadline = Date.now() + 30_000;
  while (!(await cdpReachable())) {
    if (spawnError) throw new Error(`could not launch browser (${binary}): ${spawnError.message}`);
    if (Date.now() > deadline) { try { proc.kill(); } catch {} throw new Error(`browser did not open debug port ${PORT} within 30s (${binary})`); }
    await sleep(300);
  }
  console.log("browser up, game loaded");
  return { started: { proc, profileDir } };
}

async function findGameTarget() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  if (!res.ok) throw new Error(`CDP /json/list -> HTTP ${res.status}`);
  let targets = await res.json();
  // Find the game page without assuming the repository/folder name (this must
  // work under any clone name): exact game URL first, then any local page
  // whose URL ends in /index.html.
  let page = targets.find((t) => t.type === "page" && t.url === GAME_URL)
    || targets.find((t) => t.type === "page" && t.url.startsWith("file://") && t.url.split(/[?#]/)[0].endsWith("/index.html"));
  if (!page) {
    // Debug Chrome is up but the game is not open yet: open it in a new tab.
    const created = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(GAME_URL)}`, { method: "PUT" });
    if (!created.ok) throw new Error("Game page not found in Chrome and opening it failed.");
    page = await created.json();
  }
  return page.webSocketDebuggerUrl;
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error("page eval failed: " + JSON.stringify(result.exceptionDetails).slice(0, 400));
    }
    return result.result.value;
  }
}

let startedChrome = null;
async function main() {
  ({ started: startedChrome } = await ensureChrome());
  const wsUrl = await findGameTarget();
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  const cdp = new CDP(ws);
  await cdp.send("Runtime.enable");
  await cdp.send("Input.setIgnoreInputEvents", { ignore: false }).catch(() => {});

  const readState = () => cdp.eval(`JSON.parse(document.getElementById('boardJson').textContent)`);
  const boardRect = () => cdp.eval(`(() => {
    const r = document.getElementById('boardWrap').getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);

  let state = await readState();
  console.log(`start: square #${state.currentPosition.index} at (${state.currentPosition.x}, ${state.currentPosition.y}), moves=${state.scoreMoves}`);
  let unwinnable = false;

  for (let turn = 0; turn < MAX_MOVES; turn++) {
    state = await readState();
    if (state.status === "won") break;

    // Termination check: square #142 is one step before the goal (#143), so
    // winning would require a dice total of exactly 1. Two dice always total
    // at least 2, so every roll from here overshoots, counts as a move, and
    // leaves the pawn on #142 forever. Stop instead of looping pointlessly.
    const goalIndex = state.board.totalSquares - 1;
    if (state.currentPosition.index === goalIndex - 1) {
      unwinnable = true;
      console.log(
        `⛔ Unwinnable state: pawn is on #${state.currentPosition.index}, one step from the goal (#${goalIndex}), ` +
        `but the exact roll needed is 1 and two dice cannot total 1. Terminating after ${state.scoreMoves} moves.`,
      );
      break;
    }

    if (state.status === "snake-or-ladder") { await sleep(1500); continue; }

    // 1) Roll the two dice (real mouse click on the button, via CDP Input).
    const btn = await cdp.eval(`(() => {
      const r = document.getElementById('rollBtn').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, disabled: document.getElementById('rollBtn').disabled };
    })()`);
    if (btn.disabled) { await sleep(300); continue; }
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: btn.x, y: btn.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: btn.x, y: btn.y, button: "left", clickCount: 1 });
    await sleep(250);

    state = await readState();
    const dice = state.lastDice;
    if (!dice) { await sleep(200); continue; }

    // 2) Overshoot on the final roll: counted as a move in-page, no drag. Roll again.
    if (!state.pendingTarget) {
      console.log(`move ${state.scoreMoves}: rolled ${dice.die1}+${dice.die2}=${dice.total} — overshoot/no target, pawn stays at #${state.currentPosition.index}; rolling again`);
      continue;
    }

    // 3) Drag the pawn from (x_s, y_s) to (x_t, y_t), cell-centre to cell-centre.
    const src = state.currentPosition, tgt = state.pendingTarget;
    const rect = await boardRect();
    const cw = rect.width / state.board.columns, ch = rect.height / state.board.rows;
    // board y=0 is the bottom row; page y grows downwards
    const centre = (c) => ({
      x: rect.x + (c.x + 0.5) * cw,
      y: rect.y + (state.board.rows - 1 - c.y + 0.5) * ch,
    });
    const s = centre(src), t = centre(tgt);
    console.log(`move ${state.scoreMoves + 1}: rolled ${dice.die1}+${dice.die2}=${dice.total} — drag (${src.x}, ${src.y}) #${src.index} -> (${tgt.x}, ${tgt.y}) #${tgt.index}`);

    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: s.x, y: s.y });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: s.x, y: s.y, button: "left", clickCount: 1 });
    const steps = 25;
    for (let i = 1; i <= steps; i++) {
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: s.x + (t.x - s.x) * (i / steps),
        y: s.y + (t.y - s.y) * (i / steps),
        button: "left",
      });
      await sleep(12);
    }
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: t.x, y: t.y, button: "left", clickCount: 1 });

    // 4) Let any snake/ladder auto-move finish before the next roll.
    await sleep(400);
    state = await readState();
    if (state.status === "snake-or-ladder") await sleep(1500);
    state = await readState();
    console.log(`   -> now at #${state.currentPosition.index} (${state.currentPosition.x}, ${state.currentPosition.y}), moves=${state.scoreMoves}, status=${state.status}`);
  }

  state = await readState();
  if (state.status === "won") {
    console.log(`🏁 WON in ${state.scoreMoves} moves.`);
  } else if (unwinnable) {
    console.log(`terminated: unwinnable at square #${state.currentPosition.index} after ${state.scoreMoves} moves.`);
    process.exitCode = 1;
  } else {
    console.log(`stopped after ${MAX_MOVES} turns: square #${state.currentPosition.index}, moves=${state.scoreMoves}, status=${state.status}`);
    process.exitCode = 1;
  }
  ws.close();
}

main()
  .catch((err) => {
    console.error("failed:", err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    // Only tear down a browser this script started; leave an attached one be.
    if (startedChrome && !KEEP_OPEN) {
      try { startedChrome.proc.kill(); } catch { /* already gone */ }
      await sleep(500);
      rmSync(startedChrome.profileDir, { recursive: true, force: true });
      console.log("closed the Chrome instance started by this script");
    } else if (startedChrome && KEEP_OPEN) {
      console.log("--keep-open: browser left running");
    }
  });
