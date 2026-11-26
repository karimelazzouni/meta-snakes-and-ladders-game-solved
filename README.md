# Browser Snakes & Ladders

A single-file browser Snakes & Ladders game (`game/index.html`: 12×12 board,
fixed layout, 2 dice, drag-the-pawn, 20 whole-game reroll retries, exact-roll
finish, provably winnable in no fewer than 10 moves), plus tools and a CLI
that let a Meta model play it through the Model API.

## Layout

| Path | What it is |
|---|---|
| `game/index.html` | The game. No dependencies; open it in any browser. Board state is rendered as JSON in its right panel (`#boardJson`). |
| `agent_tools/tools.mjs` | Model-API tools: `get_current_board` and `execute_game_instruction` (`move_pawn` / `roll_dice` / `reroll_dice`). Browser-agnostic via a small `(browser, tab)` interface. |
| `agent_tools/cdp.mjs` | Dependency-free Chrome DevTools Protocol client producing a `(browser, tab)` for the tools. |
| `game/agent_harness.mjs` | CLI: launches a browser, loads the game, and plays it to completion with the Meta model (exports `runGame()` for reuse). |
| `game/intelligence_test.mjs` | Plays up to 20 fresh games and reports average moves per game (the model's score; lower is better, minimum possible 10). |
| `game/play.mjs` | Scripted (non-model) solver: plays perfectly via CDP once Chrome runs with `--remote-debugging-port=9222`. |
| `agent_tools/README.md` | Tool signatures, parameters, and the tab interface in detail. |

## Setup

Requirements: Node ≥ 22 (no `npm install` — everything uses Node built-ins),
a Chrome-family browser, and a Meta Model API key. Configure via the root
`.env` (never commit it):

```ini
META_MODEL_API_KEY=<your key>
BROWSER_BINARY=            # empty = installed Google Chrome (the default on every OS);
                           # or a browser executable / .app path, e.g. stock Edge on Windows:
                           # C:\Program Files\Microsoft\Edge\Application\msedge.exe
META_MODEL_NAME=muse-spark-1.3-contributor   # default (contributor build, cheaper)
```

With `BROWSER_BINARY` empty, the harness launches the installed Google
Chrome and always opens the CDP debug port (`--remote-debugging-port`,
default 9222), so no browser configuration is needed. Any Chromium browser
also works via `BROWSER_BINARY` (Chrome, Edge, Brave — they all speak CDP).
Safari has no CDP debug port, so the harness cannot automate it; Safari is
manual-play only (it opens `game/index.html` fine).

## Play it yourself

Open `game/index.html` in a browser. Roll the 2 dice, drag the pawn to the
highlighted square (wrong drops snap back), climb ladders / slide down snakes,
spend at most 20 "Spin again" retries per game, and land exactly on square
#143 to win.

## Let the model play it (the tools)

```bash
node game/agent_harness.mjs                 # one full game; --help for flags
node game/agent_harness.mjs --api responses # Responses API instead of Chat Completions
node game/agent_harness.mjs --keep-open     # leave the browser open afterwards
```

The harness launches the browser (throwaway profile + CDP port), then holds a
continuous conversation with the model. Two interaction paradigms are
supported via `--api`:

- **`chat` (default)** — Chat Completions: every request sends the tool
  definitions and all previous turns. Portable across OpenAI-compatible APIs;
  no conversation state is stored server-side.
- **`responses`** — Responses API: `previous_response_id` threads a native
  multi-turn conversation, only new items are sent per turn, and reasoning is
  preserved across tool turns (better token efficiency). Trade-off: the spec
  is Meta/OpenAI-only (vendor lock-in) and the conversation state is stored
  on the vendor's server.

Either way, the board is **never** embedded in a message by the harness — the
model sees state only via tool results (`get_current_board`,
`execute_game_instruction` in `agent_tools/tools.mjs`). The conversation is
saved to `game/agent_transcript.json`.

## Assess the model (intelligence test)

```bash
node game/intelligence_test.mjs        # 20 games (the maximum)
node game/intelligence_test.mjs 5      # 5 games
node game/intelligence_test.mjs 5 --api responses   # same, via the Responses API
```

Each run is a fresh browser + fresh game. It prints per-run moves, win rate,
and **average moves per won game**, and writes `game/intelligence_results.json`.
Start small: every game is many model turns.

## Tests

```bash
node agent_tools/tools.test.mjs   # offline tool tests (fake tab; no browser/API)
node game/agent_harness.test.mjs  # offline browser-launch tests (no browser/API)
node --check game/agent_harness.mjs
```

## Notes

- On locked-down machines, endpoint-security software may stop some
  downloaded browser builds at launch. If that happens, leave
  `BROWSER_BINARY` empty to use the installed Google Chrome instead.
- Retrying a dice roll is limited to 20 per game; the model is prompted to
  spend them mainly when a pending move would land on a snake head.
