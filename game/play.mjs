#!/usr/bin/env node
/*
 * Plays the Snakes & Ladders game (index.html) in a Chrome instance that was
 * launched with --remote-debugging-port=9222, using only Node >= 22 built-ins
 * (global fetch + WebSocket) and the Chrome DevTools Protocol — no npm deps.
 *
 * Launch Chrome first (isolated throwaway profile):
 *   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
 *     --user-data-dir=/tmp/sl-chrome-profile --remote-debugging-port=9222 \
 *     --no-first-run "file:///path/to/BrowserSnakeAndLadders/game/index.html"
 *
 * (Any Chromium browser works here, e.g. stock Edge — but Safari has no CDP
 * debug port, so this script cannot drive it.)
 *
 * Then:  node play.mjs [maxMoves]
 */
"use strict";

const PORT = 9222;
const MAX_MOVES = Number(process.argv[2] || 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function findGameTarget() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  if (!res.ok) throw new Error(`CDP /json/list -> HTTP ${res.status}`);
  const targets = await res.json();
  const page = targets.find((t) => t.type === "page" && t.url.includes("BrowserSnakeAndLadders"));
  if (!page) {
    throw new Error("Game page not found in Chrome. Open index.html in the debug Chrome instance first.");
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

async function main() {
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

  for (let turn = 0; turn < MAX_MOVES; turn++) {
    state = await readState();
    if (state.status === "won") break;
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
  } else {
    console.log(`stopped after ${MAX_MOVES} turns: square #${state.currentPosition.index}, moves=${state.scoreMoves}, status=${state.status}`);
    process.exitCode = 1;
  }
  ws.close();
}

main().catch((err) => {
  console.error("failed:", err.message);
  console.error("Is Chrome running with --remote-debugging-port=9222 and the game page open?");
  process.exit(1);
});
