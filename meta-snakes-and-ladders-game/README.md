# Snakes & Ladders

## Contents

- `index.html` — the entire game: a single, self-contained HTML file. No
  dependencies, no build step, no server required. Open it in any modern
  browser.

## What the game has

- A 12 × 12 board (144 squares, numbered 0–143) drawn along a snake-like
  path that starts at `(0, 0)` in the bottom-left corner.
- A fixed, hard-coded board layout (snakes, ladders, colours) that is the
  same on every load — open or refresh the page and you always get the
  same game.
- One red pawn, starting at `(0, 0)`, and a score counter of moves made.
- Two dice, a "Roll 2 dice" button, and a highlighted target square after
  every roll.
- Ladders that carry the pawn up and snakes that slide it down, moved
  automatically by the game when landed on.
- A limited number of "Spin again" retries (shown in the side panel) that
  let you discard a roll and spin again instead of moving.
- A board-state panel (JSON) describing the whole board: every square, the
  snakes and ladders, the pawn's current position, the dice, the score,
  and the pending target.

## How it is played

1. Press **Roll 2 dice**. The two dice roll, their total is shown, and the
   target square for this turn is highlighted; the Roll button greys out.
2. **Drag the pawn** with the mouse from its current square
   `(x_s, y_s)` to the highlighted target square `(x_t, y_t)`. Dropping it
   anywhere else sends it back to where it was — you can only roll again
   after making the correct move.
3. If the pawn lands on the foot of a ladder, it climbs up automatically;
   if it lands on a snake's head, it slides down automatically.
4. Instead of moving, you may press **Spin again** to discard the roll and
   spin the dice again — but retries are limited for the whole game (the
   panel shows how many remain), so spend them wisely.
5. The final square (#143) must be reached with an **exact** dice total:
   overshooting still counts as a move, the pawn stays where it is, and
   you roll (or use a retry) again. The game can be won in no fewer than
   10 moves.
