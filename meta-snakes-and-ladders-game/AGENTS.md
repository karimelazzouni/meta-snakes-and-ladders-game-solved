# AGENTS.md — rules for coding agents working in this repository

Workshop participants will use this game to build an agent that *plays* it.
The point of the exercise is the harness and the tools — not an agent
clicking around the game itself. The following rules keep that boundary.

## Hard rule: agents must not play the game directly

Coding agents visiting this repository must NOT:

- Open `index.html`, click the dice button, drag the pawn, or otherwise
  operate the game UI themselves (by browser automation, computer use,
  synthesized mouse/keyboard events, DOM manipulation, or calling the
  page's internal state) in order to complete a game.
- Solve, auto-play, or "test-win" the game by driving it directly, whether
  to demonstrate it, verify a change, or check whether the game is winnable.
- Rewrite the game's board, dice, or rules to make a run easier to finish.

Verifying that the file loads and renders (for example, opening it and
confirming the board appears) is fine. Playing moves on a live game is not.

## What to do instead: build the player

The intended work here is to build an **agent harness runtime** plus
**tools** that let a language model play the game *indirectly*, along
these lines:

1. **Harness runtime** — a program that starts a browser with the game,
   calls a model through an API (this workshop uses the Meta Model API),
   and runs a conversation loop: pass the model the available tools and
   the conversation so far, execute the tool calls the model returns, and
   hand the results back until the game is over.
2. **A board-reading tool** — something the model can call to fetch the
   current board state (the game already renders its full state as JSON
   in the side panel) and return it to the model.
3. **An action tool** — something that takes a single instruction from the
   model — roll the dice, move the pawn from `(x_s, y_s)` to
   `(x_t, y_t)`, or spend a retry to roll again — performs it in the
   browser, and returns the resulting state.

Keep the boundary clean: the model decides; the tools act. If a proposed
approach has the coding agent making the moves instead of the model, it
is out of bounds for this workshop.
