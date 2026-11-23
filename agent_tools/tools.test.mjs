/*
 * Offline tests for ./tools.mjs using a fake (browser, tab) — no browser,
 * no model API. Run: node agent_tools/tools.test.mjs
 */
import assert from "node:assert/strict";
import {
  TOOL_DEFINITIONS,
  RESPONSES_TOOL_DEFINITIONS,
  createGameTools,
  getCurrentBoard,
  executeGameInstruction,
} from "./tools.mjs";

function fakeBoard(overrides = {}) {
  return {
    board: { columns: 12, rows: 12, totalSquares: 144 },
    currentPosition: { index: 10, x: 10, y: 0 },
    scoreMoves: 1,
    retries: { total: 20, used: 0, remaining: 20 },
    lastDice: { die1: 3, die2: 4, total: 7 },
    pendingTarget: { index: 17, x: 6, y: 1 },
    status: "awaiting-move",
    snakes: {}, ladders: {},
    ...overrides,
  };
}

function fakeTab(boardSequence) {
  // boardSequence: array of boards; each boardJson read shifts until the last, which repeats.
  const boards = [...boardSequence];
  const mouseEvents = [];
  let rollClicks = 0, rerollClicks = 0;
  const tab = {
    kind: "fake",
    async evaluate(expression) {
      if (expression.startsWith("JSON.parse") && expression.includes("boardJson")) {
        return boards.length > 1 ? boards.shift() : boards[0];
      }
      if (expression.includes("boardJson")) return JSON.stringify(boards[0]); // .textContent read
      if (expression.includes("boardWrap")) {
        return { x: 0, y: 0, width: 1200, height: 1200 }; // 100px cells
      }
      if (expression.includes("#rollBtn")) { rollClicks++; return { x: 1300, y: 100, disabled: false }; }
      if (expression.includes("#rerollBtn")) { rerollClicks++; return { x: 1300, y: 150, disabled: false }; }
      throw new Error("unexpected evaluate: " + expression.slice(0, 80));
    },
    mouse: {
      move: async (x, y, opts) => mouseEvents.push(["move", Math.round(x), Math.round(y)]),
      down: async (x, y) => mouseEvents.push(["down", Math.round(x), Math.round(y)]),
      up: async (x, y) => mouseEvents.push(["up", Math.round(x), Math.round(y)]),
    },
  };
  return { tab, mouseEvents, clicks: () => ({ rollClicks, rerollClicks }) };
}

const browser = { kind: "fake-browser" };

// 1) definitions shape (Meta Chat Completions + Responses flavours)
assert.equal(TOOL_DEFINITIONS.length, 2);
assert.equal(TOOL_DEFINITIONS[0].function.name, "get_current_board");
assert.equal(TOOL_DEFINITIONS[1].function.name, "execute_game_instruction");
assert.deepEqual(
  TOOL_DEFINITIONS[1].function.parameters.properties.action.enum,
  ["move_pawn", "roll_dice", "reroll_dice"],
);
assert.equal(RESPONSES_TOOL_DEFINITIONS[1].name, "execute_game_instruction");
assert.equal(RESPONSES_TOOL_DEFINITIONS[1].function, undefined);
console.log("ok - tool definitions (chat + responses formats)");

// 2) get_current_board reads and returns the board
{
  const { tab } = fakeTab([fakeBoard()]);
  const res = await getCurrentBoard(browser, tab);
  assert.equal(res.ok, true);
  assert.equal(res.board.currentPosition.index, 10);
  console.log("ok - get_current_board");
}

// 3) move_pawn with wrong source is rejected without touching the mouse
{
  const { tab, mouseEvents } = fakeTab([fakeBoard()]);
  const tools = createGameTools(browser, tab);
  const res = await tools.execute("execute_game_instruction",
    JSON.stringify({ action: "move_pawn", x_s: 0, y_s: 0, x_t: 6, y_t: 1 }));
  assert.equal(res.ok, false);
  assert.match(res.error, /not the pawn's current position/);
  assert.equal(mouseEvents.length, 0);
  console.log("ok - move_pawn rejects wrong source, no mouse events");
}

// 4) move_pawn with the pending target drags source-centre -> target-centre
{
  const before = fakeBoard();
  const after = fakeBoard({
    currentPosition: { index: 17, x: 6, y: 1 }, scoreMoves: 2,
    pendingTarget: null, status: "awaiting-roll",
  });
  const { tab, mouseEvents } = fakeTab([before, before, after]);
  const res = await executeGameInstruction(browser, tab,
    { action: "move_pawn", x_s: 10, y_s: 0, x_t: 6, y_t: 1 });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(mouseEvents[0], ["move", 1050, 1150]); // centre of (10,0)
  assert.deepEqual(mouseEvents.at(-1), ["up", 650, 1050]); // centre of (6,1)
  assert.ok(mouseEvents.filter((e) => e[0] === "move").length > 10, "gradual drag");
  console.log("ok - move_pawn drags (10,0) centre to (6,1) centre");
}

// 5) reroll_dice while a move is pending spends a retry (clicks #rerollBtn)
{
  const pending = fakeBoard();
  const after = fakeBoard({ retries: { total: 20, used: 1, remaining: 19 } });
  const { tab, clicks } = fakeTab([pending, after]);
  const res = await executeGameInstruction(browser, tab, { action: "reroll_dice" });
  assert.equal(res.ok, true);
  assert.equal(res.mode, "retry");
  assert.equal(clicks().rerollClicks, 1);
  console.log("ok - reroll_dice in awaiting-move spends a retry");
}

// 6) reroll_dice with no retries left is refused
{
  const pending = fakeBoard({ retries: { total: 20, used: 20, remaining: 0 } });
  const { tab, clicks } = fakeTab([pending]);
  const res = await executeGameInstruction(browser, tab, { action: "reroll_dice" });
  assert.equal(res.ok, false);
  assert.match(res.error, /No retries left/);
  assert.equal(clicks().rerollClicks, 0);
  console.log("ok - reroll_dice refuses when retries are exhausted");
}

// 7) roll_dice at the start of a turn (awaiting-roll) clicks #rollBtn
{
  const start = fakeBoard({ status: "awaiting-roll", pendingTarget: null, lastDice: null });
  const after = fakeBoard(); // awaiting-move with a pending target
  const { tab, clicks } = fakeTab([start, after]);
  const res = await executeGameInstruction(browser, tab, { action: "roll_dice" });
  assert.equal(res.ok, true);
  assert.equal(res.action, "roll_dice");
  assert.equal(res.mode, "roll");
  assert.equal(clicks().rollClicks, 1);
  assert.equal(clicks().rerollClicks, 0);
  console.log("ok - roll_dice rolls at the beginning of a turn");
}

// 8) roll_dice when a roll is already pending is rejected (no clicks, no retry spent)
{
  const pending = fakeBoard(); // awaiting-move
  const { tab, clicks } = fakeTab([pending]);
  const res = await executeGameInstruction(browser, tab, { action: "roll_dice" });
  assert.equal(res.ok, false);
  assert.match(res.error, /already rolled this turn/);
  assert.equal(clicks().rollClicks, 0);
  assert.equal(clicks().rerollClicks, 0);
  console.log("ok - roll_dice rejects when a move is already pending");
}

// 9) reroll_dice after an endgame overshoot spends a retry via #rerollBtn (not #rollBtn)
{
  const overshot = fakeBoard({
    status: "awaiting-roll", pendingTarget: null,
    currentPosition: { index: 140, x: 3, y: 11 },
    overshootRetryAvailable: true,
    retries: { total: 20, used: 1, remaining: 19 },
  });
  const after = fakeBoard({ retries: { total: 20, used: 2, remaining: 18 } });
  const { tab, clicks } = fakeTab([overshot, overshot, after]);
  const res = await executeGameInstruction(browser, tab, { action: "reroll_dice" });
  assert.equal(res.ok, true);
  assert.equal(res.mode, "retry-overshoot");
  assert.equal(clicks().rerollClicks, 1);
  assert.equal(clicks().rollClicks, 0);
  console.log("ok - reroll_dice after an overshoot spends a retry instead of a counted roll");
}

// 10) unknown tool / bad JSON via the dispatcher returns ok:false, never throws
{
  const { tab } = fakeTab([fakeBoard()]);
  const tools = createGameTools(browser, tab);
  assert.equal((await tools.execute("nope", {})).ok, false);
  assert.equal((await tools.execute("execute_game_instruction", "{bad json")).ok, false);
  console.log("ok - dispatcher error handling");
}

console.log("\nAll agent_tools tests passed.");
