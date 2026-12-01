/*
 * Minimal Chrome DevTools Protocol (CDP) browser/tab factory, Node >= 22
 * built-ins only (global fetch + WebSocket). Used by ../game/agent_harness.mjs
 * to obtain the (browser, tab) pair the game tools in ./tools.mjs operate on.
 *
 * The "tab" produced here implements the tab interface the tools expect:
 *   tab.evaluate(expression: string) -> Promise<any>   (value returned by value)
 *   tab.mouse.move(x, y) / tab.mouse.down() / tab.mouse.up() -> Promise<void>
 * Playwright/Puppeteer pages can be adapted to the same interface with
 * adaptPlaywrightPage / adaptPuppeteerPage in ./tools.mjs.
 */

export class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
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
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        "page evaluation failed: " + JSON.stringify(result.exceptionDetails).slice(0, 400),
      );
    }
    return result.result.value;
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

async function openWebSocket(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  return ws;
}

/** Wrap a connected CdpClient as a tools-compatible tab. */
export function cdpTab(cdp) {
  return {
    kind: "cdp",
    evaluate: (expression) => cdp.evaluate(expression),
    mouse: {
      move: (x, y, { button } = {}) =>
        cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, ...(button ? { button } : {}) }),
      down: (x, y) =>
        cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }),
      up: (x, y) =>
        cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }),
    },
  };
}

/**
 * Connect to a Chrome instance already running with
 * --remote-debugging-port=<port>, find (or open) the game page, and return
 * { browser, tab } in the shape the game tools expect.
 */
/**
 * Is this CDP target the game page? Matching is deliberately independent of
 * the repository/folder name (cloning under any name must work): prefer the
 * exact game URL, then an explicit urlMarker if one was supplied, then any
 * local page whose URL ends in /index.html.
 */
export function isGameTarget(t, { gameUrl = null, urlMarker = null } = {}) {
  if (!t || t.type !== "page" || typeof t.url !== "string") return false;
  if (gameUrl && t.url === gameUrl) return true;
  if (urlMarker && t.url.includes(urlMarker)) return true;
  return t.url.startsWith("file://") && t.url.split(/[?#]/)[0].endsWith("/index.html");
}

export async function connectToGame({ port = 9222, urlMarker = null, gameUrl = null } = {}) {
  const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!listRes.ok) throw new Error(`CDP /json/list returned HTTP ${listRes.status} — is Chrome running with --remote-debugging-port=${port}?`);
  let targets = await listRes.json();
  let page = targets.find((t) => isGameTarget(t, { gameUrl, urlMarker }));

  if (!page && gameUrl) {
    // Chrome requires PUT to open a new target.
    const newRes = await fetch(
      `http://127.0.0.1:${port}/json/new?${encodeURIComponent(gameUrl)}`,
      { method: "PUT" },
    );
    if (!newRes.ok) throw new Error(`CDP /json/new returned HTTP ${newRes.status}`);
    page = await newRes.json();
  }
  if (!page) throw new Error("Game page not found in Chrome and no gameUrl supplied to open it.");

  const ws = await openWebSocket(page.webSocketDebuggerUrl);
  const cdp = new CdpClient(ws);
  await cdp.send("Runtime.enable");

  const browser = {
    kind: "chrome-cdp",
    port,
    target: { id: page.id, url: page.url, title: page.title },
    cdp,
    close: () => cdp.close(),
  };
  return { browser, tab: cdpTab(cdp) };
}
