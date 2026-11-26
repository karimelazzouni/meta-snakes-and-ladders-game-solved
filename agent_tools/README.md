# agent_tools — Meta Model API tools for Snakes & Ladders

Tools a Meta model calls through the Model API
([tool-calling docs](https://dev.meta.ai/docs/tool-calling#defining-tools))
to play `../game/index.html`. The model never touches the browser directly:
the harness executes each tool call here and returns the result as a `tool`
message in the ongoing conversation.

## Files

| File | What it is |
|---|---|
| `tools.mjs` | The two tool definitions + their executors, and the `(browser, tab)` dispatcher (`createGameTools`). No dependencies. |
| `cdp.mjs` | Minimal Chrome DevTools Protocol client (`connectToGame`) that produces a `(browser, tab)` pair for `tools.mjs`. Node ≥ 22 built-ins only. |
| `tools.test.mjs` | Offline tests with a fake tab. Run: `node agent_tools/tools.test.mjs` |
| (project root) `.env` | `META_MODEL_API_KEY` for the harness, shared by `agent_tools` and `game`. Never commit a real key. |

The CLI harness that starts the browser and holds the conversation with the
model lives in `../game/agent_harness.mjs`. It launches the browser binary
from `BROWSER_BINARY` in the project-root `.env` (falling back to installed
Google Chrome when unset/missing), loads `game/index.html`, and calls the
model named by `META_MODEL_NAME` (default `muse-spark-1.3-contributor`):

```bash
node game/agent_harness.mjs [--max-turns 250] [--model <id>] [--keep-open]
```

## The two tools

Definitions are exported in both API flavours:

- `TOOL_DEFINITIONS` — Chat Completions format (`function` metadata nested
  under `function`). This is what `game/agent_harness.mjs` sends.
- `RESPONSES_TOOL_DEFINITIONS` — Responses API format (flat
  `name`/`description`/`parameters`).

### `get_current_board` — (browser, tab) → board

Reads `#boardJson` in the tab and returns `{ ok: true, board }`: board
dimensions, `snakes`, `ladders`, `currentPosition {index, x, y}`,
`scoreMoves`, `retries {total, used, remaining}`, `lastDice`,
`pendingTarget` (square the pawn must be dragged to, or `null`), `status`
(`awaiting-roll` | `awaiting-move` | `snake-or-ladder` | `won`), and all cells.

### `execute_game_instruction` — (browser, tab, instruction) → result + board

`instruction` is exactly one of:

```json
{ "action": "move_pawn", "x_s": 10, "y_s": 0, "x_t": 6, "y_t": 1 }
{ "action": "roll_dice" }
{ "action": "reroll_dice" }
```

- **move_pawn** validates `(x_s, y_s)` against `currentPosition` and
  `(x_t, y_t)` against `pendingTarget` *before* touching the mouse (the game
  itself also rejects wrong drops), then performs a real gradual mouse drag,
  cell-centre to cell-centre, and waits out any snake/ladder auto-move.
- **roll_dice** rolls the two dice at the beginning of a turn, when you still
  haven't rolled this turn (`status` is `awaiting-roll`). If a move is
  already pending it returns an error telling you to move the pawn or spend a
  retry instead.
- **reroll_dice** spins the dice again instead of moving: it clicks
  **Spin again (retry)** — spending one of the 20 whole-game retries — when a
  move is pending. With no retries left it returns
  `{ ok: false, error: "No retries left…" }`. (While `awaiting-roll` it
  behaves like `roll_dice`, for backward compatibility.)

Both return the settled board, so the model can decide its next call from the
tool result alone.

## The (browser, tab) interface

Tools are framework-agnostic. A `tab` must provide:

```js
tab.evaluate(expression)          // -> Promise<any> (result by value)
tab.mouse.move(x, y, opts?)
tab.mouse.down(x, y)
tab.mouse.up(x, y)
```

Provided ways to get one:

- `connectToGame({ port, gameUrl })` from `cdp.mjs` — Chrome/Chromium over
  CDP (what the harness uses; works with the installed Google Chrome, or
  stock Edge on Windows, on machines where some test browsers may be blocked
  by endpoint-security software). Safari exposes no CDP port and is not supported here.
- `adaptPlaywrightPage(page)` / `adaptPuppeteerPage(page)` in `tools.mjs`.

A `browser` argument is required by every tool (it identifies the browser
instance the tab belongs to) even where a given operation only needs the tab.

## Direct use (without the model)

```js
import { connectToGame } from "./cdp.mjs";
import { createGameTools } from "./tools.mjs";

const { browser, tab } = await connectToGame({ port: 9222 });
const tools = createGameTools(browser, tab);

console.log(await tools.execute("get_current_board", {}));
console.log(await tools.execute("execute_game_instruction",
  { action: "reroll_dice" }));
console.log(await tools.execute("execute_game_instruction",
  { action: "move_pawn", x_s: 0, y_s: 0, x_t: 5, y_t: 0 }));
```
