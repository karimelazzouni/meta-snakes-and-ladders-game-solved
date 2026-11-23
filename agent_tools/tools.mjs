/*
 * Meta Model API tools for the Snakes & Ladders game (game/index.html).
 *
 * Tool format follows https://dev.meta.ai/docs/tool-calling#defining-tools
 * (Chat Completions flavour: function metadata nested under `function`).
 * RESPONSES_TOOL_DEFINITIONS exports the flat Responses-API flavour of the
 * same two tools.
 *
 * The tools are browser-framework agnostic. They operate on a (browser, tab)
 * pair where `tab` implements:
 *   tab.evaluate(expression: string) -> Promise<any>
 *   tab.mouse.move(x, y, opts?) / tab.mouse.down(x, y) / tab.mouse.up(x, y)
 * Use connectToGame() from ./cdp.mjs for a Chrome/CDP tab, or the
 * adaptPlaywrightPage / adaptPuppeteerPage adapters below.
 *
 * Two tools:
 *   get_current_board        — read the current board, return it to the caller
 *   execute_game_instruction — exactly one of:
 *       { action: "move_pawn", x_s, y_s, x_t, y_t }  drag the pawn
 *       { action: "roll_dice" }                      roll the dice at the start of a turn
 *       { action: "reroll_dice" }                    spin the dice again (spends a retry)
 * "roll_dice" is the start-of-turn roll (only valid while no roll is pending);
 * "reroll_dice" spends one of the player's 20 whole-game retries ("Spin again")
 * when a move is pending. For backward compatibility, "reroll_dice" while the
 * game is awaiting a roll behaves like "roll_dice".
 */

export const TOOL_NAMES = {
  GET_BOARD: "get_current_board",
  EXECUTE: "execute_game_instruction",
};

const MOVE_PARAMETERS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["move_pawn", "roll_dice", "reroll_dice"],
      description:
        "The instruction to execute. 'move_pawn' drags the pawn from (x_s, y_s) to (x_t, y_t). " +
        "'roll_dice' rolls the two dice at the beginning of a turn, when no roll has been made yet this turn " +
        "(board status 'awaiting-roll'). 'reroll_dice' spins the dice again instead of moving, spending one of " +
        "the 20 whole-game retries to discard a pending roll.",
    },
    x_s: { type: "integer", minimum: 0, maximum: 11, description: "Source column of the pawn. Required for move_pawn; must equal the board's currentPosition.x." },
    y_s: { type: "integer", minimum: 0, maximum: 11, description: "Source row of the pawn (0 = bottom row). Required for move_pawn; must equal currentPosition.y." },
    x_t: { type: "integer", minimum: 0, maximum: 11, description: "Target column. Required for move_pawn; must equal pendingTarget.x — the game rejects any other destination." },
    y_t: { type: "integer", minimum: 0, maximum: 11, description: "Target row (0 = bottom row). Required for move_pawn; must equal pendingTarget.y." },
  },
  required: ["action"],
  additionalProperties: false,
};

/** Chat Completions format (nested under `function`) — used by the harness. */
export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: TOOL_NAMES.GET_BOARD,
      description:
        "Read the current Snakes & Ladders board from the browser tab and return it. " +
        "Returns the full game state as JSON: board dimensions, snakes, ladders, currentPosition {index,x,y}, " +
        "scoreMoves, retries {total, used, remaining}, lastDice, pendingTarget (the square the pawn must be " +
        "dragged to, or null), status ('awaiting-roll' | 'awaiting-move' | 'snake-or-ladder' | 'won'), and every cell. " +
        "Call this first, and again whenever you need fresh state.",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: TOOL_NAMES.EXECUTE,
      description:
        "Execute exactly one game instruction in the browser tab, then return the resulting board. " +
        "move_pawn: drags the pawn from (x_s, y_s) to (x_t, y_t) with a real mouse drag; the game accepts it only " +
        "if (x_s, y_s) is the current position and (x_t, y_t) is the pending target from the last dice roll — any " +
        "other destination is rejected and the pawn returns to its square. " +
        "roll_dice: rolls the two dice at the beginning of a turn, when you still haven't rolled this turn " +
        "(board status 'awaiting-roll'); after it, the board's pendingTarget is where the pawn must move. " +
        "reroll_dice: spins the dice again instead of moving, spending one of the 20 retries for the whole game " +
        "to discard the pending roll. Use a retry sparingly, e.g. when the pending target is a snake head.",
      parameters: MOVE_PARAMETERS,
    },
  },
];

/** Responses API format (flat) — the same tools, for Responses-API harnesses. */
export const RESPONSES_TOOL_DEFINITIONS = TOOL_DEFINITIONS.map((t) => ({
  type: "function",
  name: t.function.name,
  description: t.function.description,
  parameters: t.function.parameters,
}));

/* ---------------- tab adapters ---------------- */

/** Adapt a Playwright Page (page.evaluate / page.mouse) to the tab interface. */
export function adaptPlaywrightPage(page) {
  return {
    kind: "playwright",
    evaluate: (expression) => page.evaluate(expression),
    mouse: {
      move: (x, y) => page.mouse.move(x, y),
      down: (x, y) => page.mouse.down(),
      up: (x, y) => page.mouse.up(),
    },
    page,
  };
}

/** Adapt a Puppeteer Page to the tab interface. */
export function adaptPuppeteerPage(page) {
  return {
    kind: "puppeteer",
    evaluate: (expression) => page.evaluate(expression),
    mouse: {
      move: (x, y) => page.mouse.move(x, y),
      down: (x, y) => page.mouse.down(),
      up: (x, y) => page.mouse.up(),
    },
    page,
  };
}

/* ---------------- helpers ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function requireTab(browser, tab) {
  if (!tab || typeof tab.evaluate !== "function" || !tab.mouse) {
    throw new Error("A valid tab (with evaluate() and mouse) is required — see the tab interface in this file's header.");
  }
  if (browser === undefined || browser === null) {
    throw new Error("A browser instance is required as the first argument.");
  }
}

/* ---------------- tool 1: read the board ---------------- */

/**
 * Take a browser instance and a tab, read the current board, return it.
 * @returns {Promise<{ok:true, board:object}>}
 */
export async function getCurrentBoard(browser, tab) {
  requireTab(browser, tab);
  const board = await tab.evaluate(
    `JSON.parse(document.getElementById('boardJson').textContent)`,
  );
  if (!board || typeof board !== "object" || !board.currentPosition) {
    throw new Error("Could not read the board — is game/index.html open in this tab?");
  }
  return { ok: true, board };
}

/* ---------------- tool 2: execute an instruction ---------------- */

async function boardAndRect(tab) {
  const [board, rect] = await Promise.all([
    tab.evaluate(`JSON.parse(document.getElementById('boardJson').textContent)`),
    tab.evaluate(`(() => {
      const r = document.getElementById('boardWrap').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    })()`),
  ]);
  return { board, rect };
}

function cellCentre(board, rect, { x, y }) {
  const cw = rect.width / board.board.columns;
  const ch = rect.height / board.board.rows;
  return {
    x: rect.x + (x + 0.5) * cw,
    y: rect.y + (board.board.rows - 1 - y + 0.5) * ch, // board y=0 is bottom; page y grows down
  };
}

async function waitForBoard(tab, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let board;
  do {
    board = await tab.evaluate(`JSON.parse(document.getElementById('boardJson').textContent)`);
    if (predicate(board)) return board;
    await sleep(150);
  } while (Date.now() < deadline);
  return board;
}

async function clickElementCentre(tab, selector) {
  const target = await tab.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, disabled: !!el.disabled };
  })()`);
  if (!target) throw new Error(`Element ${selector} not found in the game page.`);
  if (target.disabled) return { disabled: true };
  await tab.mouse.move(target.x, target.y);
  await tab.mouse.down(target.x, target.y);
  await tab.mouse.up(target.x, target.y);
  return { disabled: false };
}

async function movePawn(browser, tab, { x_s, y_s, x_t, y_t }) {
  for (const [name, v] of Object.entries({ x_s, y_s, x_t, y_t })) {
    if (!Number.isInteger(v)) return { ok: false, error: `move_pawn requires integer ${name}.`, board: (await getCurrentBoard(browser, tab)).board };
  }
  const { board, rect } = await boardAndRect(tab);
  const cur = board.currentPosition;
  const tgt = board.pendingTarget;

  if (board.status !== "awaiting-move" || !tgt) {
    return { ok: false, error: `No move is pending (status=${board.status}). Roll the dice first with roll_dice.`, board };
  }
  if (x_s !== cur.x || y_s !== cur.y) {
    return { ok: false, error: `Source (${x_s}, ${y_s}) is not the pawn's current position (${cur.x}, ${cur.y}).`, board };
  }
  if (x_t !== tgt.x || y_t !== tgt.y) {
    return {
      ok: false,
      error: `Target (${x_t}, ${y_t}) is not the pending target (${tgt.x}, ${tgt.y}) from the dice roll. ` +
             `The game would reject this drop and return the pawn to (${cur.x}, ${cur.y}).`,
      board,
    };
  }

  const s = cellCentre(board, rect, cur);
  const t = cellCentre(board, rect, tgt);
  await tab.mouse.move(s.x, s.y);
  await tab.mouse.down(s.x, s.y);
  const steps = 25;
  for (let i = 1; i <= steps; i++) {
    await tab.mouse.move(s.x + (t.x - s.x) * (i / steps), s.y + (t.y - s.y) * (i / steps), { button: "left" });
    await sleep(12);
  }
  await tab.mouse.up(t.x, t.y);

  // Wait until the drop has registered and any snake/ladder auto-move
  // (if the pawn landed on one) has finished.
  const after = await waitForBoard(tab, (b) => b.status !== "snake-or-ladder" && b.status !== "awaiting-move");
  const moved = after.currentPosition.index !== cur.index || after.scoreMoves !== board.scoreMoves;
  return {
    ok: moved,
    action: "move_pawn",
    ...(moved ? {} : { error: "The pawn did not move — the drop may have missed the target square." }),
    board: after,
  };
}

async function clickRollButton(browser, tab, board, action) {
  const { disabled } = await clickElementCentre(tab, "#rollBtn");
  if (disabled) return { ok: false, error: "The Roll button is disabled right now.", board };
  const after = await waitForBoard(tab, (b) => b.lastDice && (b.pendingTarget || b.status === "awaiting-roll"));
  return { ok: true, action, mode: "roll", board: after };
}

function unsettledBoardError(board, after) {
  if (board.status === "won") return { ok: false, error: "The game is already won — no more dice spins.", board };
  if (board.status === "snake-or-ladder") {
    return { ok: false, error: "A snake/ladder is still moving the pawn; try again once it settles.", board: after };
  }
  return null;
}

/** Roll the dice at the beginning of a turn, when no roll is pending yet. */
async function rollDice(browser, tab) {
  const { board } = await getCurrentBoard(browser, tab);
  const settled = await waitForBoard(tab, (b) => b.status !== "snake-or-ladder");
  const blocked = unsettledBoardError(board, settled);
  if (blocked) return blocked;

  if (board.status === "awaiting-move") {
    return {
      ok: false,
      error: "You have already rolled this turn and a move is pending. Either move the pawn to the pending " +
             "target, or use reroll_dice to spend a retry and spin again.",
      board,
    };
  }
  // status === "awaiting-roll": the start-of-turn roll.
  return clickRollButton(browser, tab, board, "roll_dice");
}

async function rerollDice(browser, tab) {
  const { board } = await getCurrentBoard(browser, tab);
  const settled = await waitForBoard(tab, (b) => b.status !== "snake-or-ladder");
  const blocked = unsettledBoardError(board, settled);
  if (blocked) return blocked;

  if (board.status === "awaiting-roll") {
    // Endgame: the last roll overshot the goal and the page is offering a
    // retry here (overshootRetryAvailable) — clicking Spin again spends a
    // retry and spins WITHOUT counting another move. Prefer that over the
    // Roll button, whose overshoots would each count as a move.
    if (board.overshootRetryAvailable) {
      if (board.retries && board.retries.remaining <= 0) {
        return { ok: false, error: "No retries left to spend on the overshoot. Roll again with roll_dice.", board };
      }
      const { disabled } = await clickElementCentre(tab, "#rerollBtn");
      if (disabled) return { ok: false, error: "The Spin again (retry) button is disabled right now.", board };
      const after = await waitForBoard(tab, (b) => b.pendingTarget || b.status === "awaiting-roll" || b.status === "won");
      return { ok: true, action: "reroll_dice", mode: "retry-overshoot", retriesRemaining: after.retries?.remaining, board: after };
    }
    // Back-compat: reroll before any roll this turn is just the roll.
    const result = await clickRollButton(browser, tab, board, "reroll_dice");
    return result;
  }

  // awaiting-move: "spin again" spends one of the 20 whole-game retries.
  if (board.retries && board.retries.remaining <= 0) {
    return { ok: false, error: "No retries left (all 20 whole-game retries have been spent). You must move the pawn.", board };
  }
  const { disabled } = await clickElementCentre(tab, "#rerollBtn");
  if (disabled) return { ok: false, error: "The Spin again (retry) button is disabled right now.", board };
  const after = await waitForBoard(tab, (b) => b.pendingTarget || b.status === "awaiting-roll" || b.status === "won");
  return { ok: true, action: "reroll_dice", mode: "retry", retriesRemaining: after.retries?.remaining, board: after };
}

/**
 * Take a browser instance, a tab, and one of the two available instructions,
 * execute it, and return the result (including the resulting board).
 * instruction: { action: "move_pawn", x_s, y_s, x_t, y_t }
 *            | { action: "roll_dice" } | { action: "reroll_dice" }
 */
export async function executeGameInstruction(browser, tab, instruction) {
  requireTab(browser, tab);
  if (!instruction || typeof instruction.action !== "string") {
    return { ok: false, error: "Instruction must include an 'action': 'move_pawn', 'roll_dice' or 'reroll_dice'." };
  }
  switch (instruction.action) {
    case "move_pawn":
      return movePawn(browser, tab, instruction);
    case "roll_dice":
      return rollDice(browser, tab);
    case "reroll_dice":
      return rerollDice(browser, tab);
    default:
      return { ok: false, error: `Unknown action '${instruction.action}'. Available: 'move_pawn', 'roll_dice', 'reroll_dice'.` };
  }
}

/* ---------------- dispatcher for a model tool-calling loop ---------------- */

/**
 * Create the (browser, tab)-bound dispatcher a model harness calls for every
 * tool_call the model returns. Returns { definitions, execute } where
 * execute(name, argumentsJsonOrObject) resolves to a JSON-stringifiable result.
 */
export function createGameTools(browser, tab) {
  requireTab(browser, tab);
  return {
    definitions: TOOL_DEFINITIONS,
    responsesDefinitions: RESPONSES_TOOL_DEFINITIONS,
    async execute(name, args) {
      let parsed = args;
      if (typeof args === "string") {
        try { parsed = JSON.parse(args || "{}"); } catch {
          return { ok: false, error: `Tool arguments were not valid JSON: ${args}` };
        }
      }
      try {
        switch (name) {
          case TOOL_NAMES.GET_BOARD:
            return await getCurrentBoard(browser, tab);
          case TOOL_NAMES.EXECUTE:
            return await executeGameInstruction(browser, tab, parsed);
          default:
            return { ok: false, error: `Unknown tool '${name}'. Available: ${Object.values(TOOL_NAMES).join(", ")}.` };
        }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) };
      }
    },
  };
}
