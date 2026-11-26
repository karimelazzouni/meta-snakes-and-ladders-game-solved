#!/usr/bin/env node
/*
 * CLI: play Snakes & Ladders with a Meta model as the brain.
 *
 * On start it:
 *   1. Launches the browser binary named by BROWSER_BINARY in the project
 *      root .env (../.env) — any Chromium browser works, e.g. stock
 *      Microsoft Edge on Windows. If BROWSER_BINARY is unset, empty, or the
 *      file does not exist, it falls back to the installed Google Chrome
 *      (the default on every OS; Safari has no CDP debug port, so the
 *      harness rejects it and Safari is manual-play only).
 *   2. Loads game/index.html (this directory's index.html) in the new
 *      browser window, in a throwaway profile, with a CDP debug port.
 *   3. Calls the Meta model through the Model API — Muse Spark by default,
 *      configurable via META_MODEL_NAME in the root .env — and plays the
 *      game to completion.
 *
 * Conversation: every Model API request sends the available tools plus the
 * previous turns (prompt + responses, including assistant tool_calls and
 * tool results). The harness NEVER passes the board directly to the model in
 * a turn message: the model only ever sees board state inside tool results,
 * obtained by calling get_current_board / execute_game_instruction itself.
 * What the model gets up front is the system prompt built below.
 *
 * Usage:
 *   node game/agent_harness.mjs [--max-turns 250] [--model <id>] [--api chat|responses] [--keep-open]
 *
 * Model-interaction paradigm (--api, or META_MODEL_API_PARADIGM):
 *   chat (default) — Chat Completions; the full previous-turn history is
 *     resent every request. Portable across OpenAI-compatible APIs and no
 *     conversation state is stored server-side.
 *   responses — Responses API; previous_response_id threads a native
 *     multi-turn conversation with reasoning preserved and only new items
 *     sent per turn (better token efficiency). Cost: the spec is Meta/
 *     OpenAI-only (vendor lock-in) and the conversation state is stored
 *     on the vendor's server (privacy / leaked-state trade-off).
 *
 * Config (root .env or environment):
 *   META_MODEL_API_KEY  required
 *   META_MODEL_NAME     default muse-spark-1.3-contributor (Muse Spark contributor build)
 *   META_MODEL_API_BASE default https://api.meta.ai/v1
 *   BROWSER_BINARY      browser executable (or .app bundle); fallback: Chrome
 *   CDP_PORT            default 9222
 *
 * Note: on locked-down machines, endpoint-security software may block
 * some browser builds; the default (installed Google Chrome) is the safe
 * choice. Launch the browser from a normal terminal session.
 */
"use strict";

import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, basename } from "node:path";

import { connectToGame } from "../agent_tools/cdp.mjs";
import { createGameTools, TOOL_DEFINITIONS, RESPONSES_TOOL_DEFINITIONS } from "../agent_tools/tools.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, "..");
const GAME_URL = "file://" + join(HERE, "index.html");
const DEFAULT_MODEL = "muse-spark-1.3-contributor"; // Muse Spark contributor build (cheaper default)
// The Model API hosts Muse Spark Open under the id "muse-spark-1.3" (the
// "open" name is not a hosted model id), so map the friendly names to it.
const MODEL_ALIASES = {
  "muse-spark-open": "muse-spark-1.3",
  "muse spark open": "muse-spark-1.3",
  "muse-spark-1.3-open": "muse-spark-1.3",
  "muse-spark-contributor": "muse-spark-1.3-contributor",
  "muse-spark-open-contributor": "muse-spark-1.3-contributor",
  contributor: "muse-spark-1.3-contributor",
};
export function resolveModelName(name) {
  const requested = (name || DEFAULT_MODEL).trim();
  return MODEL_ALIASES[requested.toLowerCase()] || requested;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- config ---------------- */

export const API_PARADIGMS = ["chat", "responses"];
export function parseArgs(argv) {
  const out = { maxTurns: 250, keepOpen: false, model: null, api: "chat" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--max-turns") out.maxTurns = Number(argv[++i]);
    else if (argv[i] === "--model") out.model = argv[++i];
    else if (argv[i] === "--api") out.api = argv[++i];
    else if (argv[i] === "--keep-open") out.keepOpen = true;
    else if (argv[i] === "--help" || argv[i] === "-h") out.help = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  out.api = String(out.api || "chat").toLowerCase();
  if (!API_PARADIGMS.includes(out.api)) {
    throw new Error(`--api must be one of: ${API_PARADIGMS.join(", ")} (got: ${out.api})`);
  }
  return out;
}

function loadEnvFile(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

/** Installed-Google-Chrome locations, per OS. The default is always Chrome. */
export function defaultChromeCandidates(platform = process.platform) {
  if (platform === "darwin") {
    return ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/opt/google/chrome/chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ];
}

/**
 * Classify a browser binary. Every Chromium-family browser (Chrome, Edge,
 * Brave, …) speaks CDP and launches the same way; Safari does not expose a
 * CDP debug port, so it can only open the game for manual play.
 */
export function browserKind(binary = "") {
  const path = String(binary).replace(/\\/g, "/");
  if (/Safari(\.app(\/|$)|$)/i.test(path)) return "safari";
  return "chromium";
}

export function resolveBrowserBinary({ env = process.env, exists = existsSync, platform = process.platform } = {}) {
  const configured = (env.BROWSER_BINARY || "").trim();
  if (configured) {
    // Allow either an executable path or a macOS .app bundle path.
    const candidates = configured.endsWith(".app")
      ? [join(configured, "Contents", "MacOS", basename(configured, ".app")), configured]
      : [configured];
    for (const candidate of candidates) {
      if (exists(candidate)) return { binary: candidate, source: "BROWSER_BINARY", kind: browserKind(candidate) };
    }
    console.warn(`BROWSER_BINARY (${configured}) not found — falling back to installed Google Chrome.`);
  }
  const defaults = defaultChromeCandidates(platform);
  const installed = defaults.find((candidate) => exists(candidate));
  if (installed) return { binary: installed, source: "default Google Chrome", kind: "chromium" };
  return { binary: defaults[0], source: "default Google Chrome (not found — install it or set BROWSER_BINARY)", kind: "chromium" };
}

/**
 * Chromium launch flags. The --remote-debugging-port flag is always present
 * so CDP works out of the box, including for the default Chrome launch when
 * the user sets no BROWSER_BINARY. Stock Edge (Windows) accepts the same
 * Chromium flags; Safari does not (see browserKind), so it is rejected
 * before launch with a pointer to Chrome/Edge.
 */
export function buildBrowserArgs({ port, profileDir, gameUrl }) {
  return [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    "--no-first-run",
    "--no-default-browser-check",
    gameUrl,
  ];
}

/* ---------------- system prompt (no board is ever embedded in it) ---------------- */

function describeTools() {
  const usage = {
    get_current_board:
      "Signature: get_current_board() -> { ok, board }. " +
      "Use it at the start of every turn to read the current board before deciding anything. " +
      "The returned board includes currentPosition, pendingTarget, lastDice, scoreMoves, retries remaining, snakes, ladders and status.",
    execute_game_instruction:
      "Signature: execute_game_instruction({ action, x_s, y_s, x_t, y_t }). " +
      "action is one of: 'roll_dice' (roll at the start of a turn, when you haven't rolled yet), " +
      "'move_pawn' (drag the pawn from (x_s, y_s) to (x_t, y_t); coordinates are required for this action and must equal currentPosition and pendingTarget respectively), " +
      "'reroll_dice' (discard the pending roll and spin again, spending one of the 20 whole-game retries). " +
      "It returns the settled board after the action.",
  };
  return TOOL_DEFINITIONS.map((t, i) => {
    const fn = t.function;
    return `${i + 1}. ${fn.name}\n   Definition: ${JSON.stringify({ name: fn.name, description: fn.description, parameters: fn.parameters })}\n   How to use: ${usage[fn.name] || fn.description}`;
  }).join("\n");
}

export function buildSystemPrompt() {
  return `You are a central brain for a javascript application that calls you through the Model API. You have the following tools available for you to use: \n${describeTools()}\nYou should aim to give the best recommended next move based on the state of the board for every turn until the game is over. At every turn you should assess whether the current move should be to:
1. Roll the dice, because you haven't yet and the game won't let you advance without that 
2. Advance the pawn by the rolled dice value - this is likely the better move according to the current state of the board and the remaining allowed retrials left
3. Retry rolling the dice, as it's more likely that the current turn will be bad because of the dice you just rolled and it's worth retrying rolling the dice again

Every new game you get 20 maximum times to retry rolling the dice, so make sure not to overuse them and use them sparingly according to whether you think you have better odds at rolling better numbers than the ones you currently have.

The objective of the game is to reach the cell of type "goal" in the least number of moves possible. The steps are reachable in no less than 10 moves, but that of course depends on tha randomness of the dice you roll. 

Play the game with that objective and you are only allowed to use the incoming board state, the desired state, optimizing for the minimum number of steps, and the tools provided for you to read the board and act on the current state (including rolling the dice, moving the pawn, or rerolling the dice).`;
}

/* ---------------- browser startup ---------------- */

async function startBrowser({ binary, port, profileDir }) {
  rmSync(profileDir, { recursive: true, force: true });
  const proc = spawn(
    binary,
    buildBrowserArgs({ port, profileDir, gameUrl: GAME_URL }),
    { stdio: "ignore" },
  );
  let spawnError = null;
  proc.on("error", (err) => { spawnError = err; });

  const deadline = Date.now() + 30_000;
  for (;;) {
    if (spawnError) throw new Error(`Could not launch browser binary ${binary}: ${spawnError.message}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return proc;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) {
      try { proc.kill(); } catch { /* ignore */ }
      throw new Error(`Browser did not open CDP port ${port} within 30s (${binary}). Is endpoint-security software blocking this binary?`);
    }
    await sleep(400);
  }
}

/* ---------------- Meta Model API (Chat Completions) ---------------- */

async function chatCompletion({ apiBase, apiKey, model, messages, tools }) {
  const res = await fetch(`${apiBase}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, tools }),
  });
  if (!res.ok) {
    throw new Error(`Model API HTTP ${res.status}: ${(await res.text()).slice(0, 600)}`);
  }
  return res.json();
}

/* ---------------- Meta Model API (Responses) ----------------
 * The alternate paradigm (--api responses): native multi-turn conversations
 * with reasoning preserved across tool turns. Context travels via
 * previous_response_id — the server stores the conversation and each request
 * sends only the new items. Trade-off (accepted when you opt in): the spec is
 * Meta/OpenAI-only (vendor lock-in) and conversation state lives on a
 * third-party server instead of only in this process (privacy/state).
 */

async function responsesCreate({ apiBase, apiKey, model, input, previousResponseId, tools }) {
  const res = await fetch(`${apiBase}/responses`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      input,
      ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
      tools,
    }),
  });
  if (!res.ok) {
    throw new Error(`Model API (Responses) HTTP ${res.status}: ${(await res.text()).slice(0, 600)}`);
  }
  return res.json();
}

export function buildResponsesInitialInput(systemPrompt, kickoff) {
  const msg = (role, text) => ({
    type: "message",
    role,
    content: [{ type: "input_text", text }],
  });
  return [msg("system", systemPrompt), msg("user", kickoff)];
}

export function getResponseFunctionCalls(response) {
  return (response?.output || []).filter((item) => item.type === "function_call");
}

export function getResponseText(response) {
  return (response?.output || [])
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content || [])
    .filter((c) => c.type === "output_text")
    .map((c) => c.text)
    .join("\n");
}

export function toFunctionCallOutputs(toolCalls, results) {
  return toolCalls.map((call, i) => ({
    type: "function_call_output",
    call_id: call.call_id,
    output: JSON.stringify(results[i]),
  }));
}

/* ---------------- main: the continuous-conversation game loop ---------------- */

/**
 * Play ONE new game end-to-end and report the outcome.
 * Used by the CLI below and by game/intelligence_test.mjs (which calls this
 * repeatedly). Starts a fresh browser/game, holds the continuous model
 * conversation, and resolves with the game's own final board summary.
 *
 * @returns {Promise<{won:boolean, moves:number, retriesUsed:number,
 *   modelTurns:number, model:string, transcriptPath:string}>}
 */
export async function runGame({ maxTurns = 250, model = null, keepOpen = false, log = console.log, api = null } = {}) {
  const apiParadigm = String(api || process.env.META_MODEL_API_PARADIGM || "chat").toLowerCase();
  if (!API_PARADIGMS.includes(apiParadigm)) {
    throw new Error(`api paradigm must be one of: ${API_PARADIGMS.join(", ")} (got: ${apiParadigm})`);
  }
  loadEnvFile(join(PROJECT_ROOT, ".env"));
  const apiKey = process.env.META_MODEL_API_KEY || process.env.MODEL_API_KEY;
  if (!apiKey) throw new Error("META_MODEL_API_KEY is not set (env or project-root .env).");
  const apiModel = resolveModelName(model || process.env.META_MODEL_NAME || process.env.META_MODEL || DEFAULT_MODEL);
  const apiBase = (process.env.META_MODEL_API_BASE || "https://api.meta.ai/v1").replace(/\/$/, "");
  const port = Number(process.env.CDP_PORT || 9222);
  const { binary, source, kind } = resolveBrowserBinary();
  if (kind === "safari") {
    throw new Error(
      "BROWSER_BINARY points at Safari, which exposes no CDP debug port so the harness cannot automate it. " +
      "Leave BROWSER_BINARY empty to use the default Google Chrome, or point it at a Chromium browser " +
      "(e.g. stock Microsoft Edge on Windows). Safari still works for manual play: just open game/index.html in it.",
    );
  }
  const profileDir = `/tmp/sl-agent-profile-${process.pid}-${Date.now()}`;

  log(`browser: ${binary} (from ${source})`);
  log(`model: ${apiModel}  api: ${apiBase}  cdp port: ${port}`);
  log("launching browser and loading game/index.html …");
  const browserProc = await startBrowser({ binary, port, profileDir });

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    try { browserProc.kill(); } catch { /* already gone */ }
    rmSync(profileDir, { recursive: true, force: true });
  };

  try {
    const { browser, tab } = await connectToGame({ port, gameUrl: GAME_URL });
    log(`connected to game tab: ${browser.target.url}`);
    const tools = createGameTools(browser, tab);

    // Flush the transcript to disk asynchronously after EVERY turn, so a
    // stalled, killed, or crashed run still leaves a current transcript.
    // Writes are serialised on a promise queue (never overlapping, never
    // blocking the game loop); the queue is awaited once at the end.
    const transcriptPath = join(HERE, "agent_transcript.json");
    let transcriptWriteQueue = Promise.resolve();
    const scheduleTranscriptFlush = (snapshot) => {
      // Serialise now so later mutation of the live arrays can't leak in.
      const text = JSON.stringify(snapshot, null, 2);
      transcriptWriteQueue = transcriptWriteQueue
        .then(() => writeFile(transcriptPath, text))
        .catch((err) => log(`warning: async transcript flush failed: ${err.message}`));
    };

    const systemPrompt = buildSystemPrompt();
    const kickoff =
      "A new game has started in the browser. Play it to completion: at every turn, first read the board " +
      "with your tools, then choose to roll the dice, move the pawn, or (sparingly) retry rolling the dice.";

    let won = false;
    let turnsUsed = 0;
    let transcript;

    if (apiParadigm === "responses") {
      // Responses paradigm: previous_response_id threads the conversation on
      // the server; each request sends only the new input items (the first
      // request sends the system prompt + kickoff). Reasoning is preserved
      // across tool turns by the API.
      log("api paradigm: responses (previous_response_id, server-managed history)");
      const responsesLog = [];
      let previousResponseId = null;
      let nextInput = buildResponsesInitialInput(systemPrompt, kickoff);
      for (let turn = 1; turn <= maxTurns; turn++) {
        turnsUsed = turn;
        const response = await responsesCreate({
          apiBase, apiKey, model: apiModel,
          input: nextInput, previousResponseId, tools: RESPONSES_TOOL_DEFINITIONS,
        });
        if (!response?.id) throw new Error("Responses API returned no id: " + JSON.stringify(response).slice(0, 400));
        previousResponseId = response.id;
        responsesLog.push({ requestInput: nextInput, responseId: response.id, output: response.output || [] });

        const text = getResponseText(response);
        if (text) log(`\n[turn ${turn}] model: ${text}`);

        const toolCalls = getResponseFunctionCalls(response);
        if (toolCalls.length === 0) {
          const check = await tools.execute("get_current_board", {});
          if (check.board?.status === "won") { won = true; break; }
          nextInput = [{
            type: "message", role: "user",
            content: [{ type: "input_text", text: "Continue: use your tools to read the board and take the best next action until the game is over." }],
          }];
          scheduleTranscriptFlush({ model: apiModel, browser: binary, paradigm: "responses", updatedAt: new Date().toISOString(), turnsUsed, turns: [...responsesLog] });
          continue;
        }

        const results = [];
        for (const call of toolCalls) {
          const result = await tools.execute(call.name, call.arguments);
          results.push(result);
          const summary = result.board
            ? ` -> #${result.board.currentPosition.index} (${result.board.currentPosition.x}, ${result.board.currentPosition.y}), moves=${result.board.scoreMoves}, status=${result.board.status}` +
              (result.board.pendingTarget ? `, target=#${result.board.pendingTarget.index}` : "") +
              (result.ok ? "" : `, ERROR: ${result.error}`)
            : ` -> ${result.ok ? "ok" : "ERROR: " + result.error}`;
          log(`[turn ${turn}] tool ${call.name}(${call.arguments})${summary}`);
          if (result.board?.status === "won") won = true;
        }
        scheduleTranscriptFlush({ model: apiModel, browser: binary, paradigm: "responses", updatedAt: new Date().toISOString(), turnsUsed, turns: [...responsesLog] });
        if (won) break;
        nextInput = toFunctionCallOutputs(toolCalls, results);
      }
      transcript = { paradigm: "responses", turns: responsesLog };
    } else {
      // Chat paradigm (default): every request carries the tool definitions
      // plus the previous turns (prompt + responses). NOTE: no board state is
      // ever written into a message here — state reaches the model only
      // inside tool results.
      log("api paradigm: chat (chat completions, full history resent each turn)");
      const messages = [
        { role: "system", content: systemPrompt },
        { role: "user", content: kickoff },
      ];
      for (let turn = 1; turn <= maxTurns; turn++) {
        turnsUsed = turn;
        const response = await chatCompletion({
          apiBase, apiKey, model: apiModel, messages, tools: tools.definitions,
        });
        const message = response.choices?.[0]?.message;
        if (!message) throw new Error("Model API returned no message: " + JSON.stringify(response).slice(0, 400));

        messages.push(message); // previous turns are passed on the next request
        if (message.content) log(`\n[turn ${turn}] model: ${message.content}`);

        const toolCalls = message.tool_calls || [];
        if (toolCalls.length === 0) {
          const check = await tools.execute("get_current_board", {});
          if (check.board?.status === "won") { won = true; break; }
          messages.push({
            role: "user",
            content: "Continue: use your tools to read the board and take the best next action until the game is over.",
          });
          scheduleTranscriptFlush({ model: apiModel, browser: binary, paradigm: "chat", updatedAt: new Date().toISOString(), turnsUsed, turns: [...messages] });
          continue;
        }

        for (const call of toolCalls) {
          const result = await tools.execute(call.function.name, call.function.arguments);
          const summary = result.board
            ? ` -> #${result.board.currentPosition.index} (${result.board.currentPosition.x}, ${result.board.currentPosition.y}), moves=${result.board.scoreMoves}, status=${result.board.status}` +
              (result.board.pendingTarget ? `, target=#${result.board.pendingTarget.index}` : "") +
              (result.ok ? "" : `, ERROR: ${result.error}`)
            : ` -> ${result.ok ? "ok" : "ERROR: " + result.error}`;
          log(`[turn ${turn}] tool ${call.function.name}(${call.function.arguments})${summary}`);
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
          if (result.board?.status === "won") won = true;
        }
        scheduleTranscriptFlush({ model: apiModel, browser: binary, paradigm: "chat", updatedAt: new Date().toISOString(), turnsUsed, turns: [...messages] });
        if (won) break;
      }
      transcript = { paradigm: "chat", turns: messages };
    }

    const finalBoard = (await tools.execute("get_current_board", {})).board;
    scheduleTranscriptFlush({ model: apiModel, browser: binary, ...transcript, updatedAt: new Date().toISOString(), turnsUsed });
    await transcriptWriteQueue; // drain pending per-turn flushes before returning
    log(`\ntranscript saved to ${transcriptPath}`);
    browser.close();
    return {
      won: finalBoard?.status === "won",
      moves: finalBoard?.scoreMoves ?? 0,
      retriesUsed: finalBoard?.retries?.used ?? 0,
      modelTurns: turnsUsed,
      model: apiModel,
      api: apiParadigm,
      transcriptPath,
    };
  } finally {
    if (!keepOpen) cleanup();
    else log("keepOpen: browser left running; close it yourself when done.");
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node game/agent_harness.mjs [--max-turns 250] [--model <id>] [--api chat|responses] [--keep-open]\n  --api chat (default): Chat Completions, full history resent each turn (portable, no server state)\n  --api responses: Responses API, previous_response_id threading (token-efficient, reasoning preserved; Meta/OpenAI only, server-stored state)");
    return;
  }
  const result = await runGame({ maxTurns: args.maxTurns, model: args.model, keepOpen: args.keepOpen, api: args.api });
  if (result.won) console.log(`🏁 Game won in ${result.moves} moves (${result.retriesUsed} retries used, ${result.modelTurns} model turns).`);
  else {
    console.error(`Game not won within ${args.maxTurns} model turns (${result.moves} moves made).`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("cli failed:", err.message);
    process.exit(1);
  });
}
