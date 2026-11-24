#!/usr/bin/env node
/*
 * Intelligence test: play the game repeatedly with the model and record how
 * many moves each game takes. The average moves per game (lower = better;
 * the board cannot be won in fewer than 10) is the score used to assess the
 * "intelligence" of the model configured in the project-root .env
 * (META_MODEL_NAME, default Muse Spark Open).
 *
 * Usage:
 *   node game/intelligence_test.mjs [runs] [--max-turns 250]
 *   runs: number of games to play — default 20, hard-capped at 20.
 *
 * Each run is a fresh browser + fresh game (runGame in ./agent_harness.mjs).
 * Runs execute sequentially because they share the CDP debug port.
 * Results are printed per run and in summary, and written to
 * game/intelligence_results.json.
 *
 * Run it yourself in a terminal (it launches a browser + spends Model API
 * calls — 20 games is a lot of turns; start with a small number, e.g. `3`).
 */
"use strict";

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { runGame } from "./agent_harness.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const MAX_RUNS = 20;

/** Parse + validate the requested run count: default 20, max 20. */
export function parseRunCount(argv) {
  let runs = MAX_RUNS;
  let maxTurns = 250;
  let api = "chat";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--max-turns") maxTurns = Number(argv[++i]);
    else if (argv[i] === "--api") api = String(argv[++i] || "").toLowerCase();
    else if (argv[i] === "--help" || argv[i] === "-h") return { help: true };
    else if (/^\d+$/.test(argv[i])) runs = Number(argv[i]);
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`runs must be a positive integer, got: ${runs}`);
  if (runs > MAX_RUNS) {
    console.warn(`Requested ${runs} runs — capped at the maximum of ${MAX_RUNS}.`);
    runs = MAX_RUNS;
  }
  if (!["chat", "responses"].includes(api)) throw new Error(`--api must be chat or responses (got: ${api})`);
  return { runs, maxTurns, api };
}

const average = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * Play `runs` fresh games sequentially and summarise.
 * @returns {Promise<{model:string, runs:number, games:Array, wins:number,
 *   winRate:number, averageMoves:number|null, averageMovesAllRuns:number|null,
 *   averageRetriesUsed:number|null, minMoves:number|null, maxMoves:number|null}>}
 */
export async function runIntelligenceTest(runs = MAX_RUNS, { maxTurns = 250, log = console.log, api = "chat" } = {}) {
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`runs must be a positive integer, got: ${runs}`);
  runs = Math.min(runs, MAX_RUNS);

  const games = [];
  for (let i = 1; i <= runs; i++) {
    log(`\n===== intelligence run ${i}/${runs} =====`);
    try {
      const result = await runGame({ maxTurns, log, api });
      games.push({ run: i, ...result });
      log(`run ${i}: ${result.won ? "WON" : "not won"} in ${result.moves} moves (${result.retriesUsed} retries, ${result.modelTurns} model turns)`);
    } catch (err) {
      games.push({ run: i, won: false, moves: null, error: String(err?.message || err) });
      log(`run ${i}: FAILED — ${err?.message || err}`);
    }
  }

  const wonGames = games.filter((g) => g.won && Number.isFinite(g.moves));
  const allMoves = games.filter((g) => Number.isFinite(g.moves)).map((g) => g.moves);
  const summary = {
    model: games.find((g) => g.model)?.model ?? null,
    api,
    runs,
    games,
    wins: wonGames.length,
    winRate: runs ? wonGames.length / runs : 0,
    // Headline intelligence score: average moves over completed (won) games.
    averageMoves: average(wonGames.map((g) => g.moves)),
    // Same average but counting every run that produced a move count.
    averageMovesAllRuns: average(allMoves),
    averageRetriesUsed: average(games.filter((g) => Number.isFinite(g.retriesUsed)).map((g) => g.retriesUsed)),
    minMoves: wonGames.length ? Math.min(...wonGames.map((g) => g.moves)) : null,
    maxMoves: wonGames.length ? Math.max(...wonGames.map((g) => g.moves)) : null,
  };

  log("\n===== intelligence test summary =====");
  log(`model: ${summary.model}  api paradigm: ${summary.api}`);
  log(`runs: ${summary.runs}, won: ${summary.wins} (${(summary.winRate * 100).toFixed(0)}%)`);
  log(`average moves per won game: ${summary.averageMoves?.toFixed(2) ?? "n/a"} (theoretical minimum: 10)`);
  log(`average moves over all runs: ${summary.averageMovesAllRuns?.toFixed(2) ?? "n/a"}`);
  log(`moves range (won games): ${summary.minMoves ?? "n/a"}–${summary.maxMoves ?? "n/a"}, avg retries/game: ${summary.averageRetriesUsed?.toFixed(2) ?? "n/a"}`);
  for (const g of games) {
    log(`  run ${g.run}: ${g.won ? "won" : "not won"}${Number.isFinite(g.moves) ? `, ${g.moves} moves` : ""}${g.error ? `, error: ${g.error}` : ""}`);
  }

  const outPath = join(HERE, "intelligence_results.json");
  writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), ...summary }, null, 2));
  log(`results written to ${outPath}`);
  return summary;
}

async function main() {
  const parsed = parseRunCount(process.argv.slice(2));
  if (parsed.help) {
    console.log("Usage: node game/intelligence_test.mjs [runs] [--max-turns 250] [--api chat|responses]   (runs: default 20, max 20)");
    return;
  }
  const summary = await runIntelligenceTest(parsed.runs, { maxTurns: parsed.maxTurns, api: parsed.api });
  if (summary.wins === 0) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("intelligence test failed:", err.message);
    process.exit(1);
  });
}
