1. Download a sandboxed or isolated Chromium-based browser if you want the agent
   separated from your everyday browser.
   
   a. [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/)
   
   b. Any other Chromium-based browser you prefer; <br/>e.g. [Brave browser](https://laptop-updates.brave.com/download/BRV010)
2. Open ./game/index.html in that browser. To just play by hand, the stock
   browser you already have is enough — Microsoft Edge on Windows, Safari on
   macOS, Chrome anywhere (the page has no dependencies).
3. To let the model play instead, see README.md (the CLIs launch the browser for you). You can launch it with
   ```
   node game/agent_harness.mjs 
   ```
   The harness automates the game over CDP, so it needs a Chromium browser:
   the default Google Chrome, or e.g. stock Edge via `BROWSER_BINARY`.
   Safari has no CDP debug port and stays manual-play only.
