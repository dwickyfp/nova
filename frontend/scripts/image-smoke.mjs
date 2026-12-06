// Browser smoke test of a running frontend container: the app renders on a
// deep link without any Content-Security-Policy violation, its bundled
// worker and blob workers start, and interactive notebook output runs its
// inline script in /output-frame.html (docker/frontend/check-image.sh checks
// the headers). Run from frontend/:
//   node scripts/image-smoke.mjs http://127.0.0.1:8080
import { chromium } from "playwright";

const base = process.argv[2] ?? "http://127.0.0.1:8080";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
const violations = [];
page.on("console", (message) => {
  if (/Content Security Policy|Refused to/i.test(message.text())) violations.push(message.text());
});
await page.addInitScript(() => {
  document.addEventListener("securitypolicyviolation", (event) => {
    console.error(
      `Refused to load: CSP ${event.violatedDirective} ${event.blockedURI} at ${event.sourceFile}:${event.lineNumber}:${event.columnNumber}`,
    );
  });
});

await page.goto(`${base}/workspaces/deep/link`, { waitUntil: "networkidle" });
// A locator wait, not waitForFunction: Playwright evaluates a waitForFunction
// predicate as a string in the page, which this policy rightly refuses.
await page.locator("#root > *").first().waitFor({ timeout: 30_000 });
const config = await page.evaluate(() => window.__LAKESPACE_CONFIG__);
if (config?.studioMapcnEnabled !== "false") throw new Error("the runtime config did not load");

// Workers: a blob worker (MapLibre) and the bundled Monaco editor worker.
const workers = await page.evaluate(async () => {
  const started = (worker) =>
    new Promise((resolve) => {
      worker.onmessage = () => resolve("ok");
      worker.onerror = () => resolve("error");
      setTimeout(() => resolve("ok"), 2000);
    });
  const blob = new Worker(URL.createObjectURL(new Blob(["postMessage(1)"], { type: "text/javascript" })));
  const results = { blob: await started(blob) };
  const scripts = [...document.querySelectorAll("script[src], link[rel=modulepreload]")].map(
    (e) => e.getAttribute("src") ?? e.getAttribute("href"),
  );
  for (const src of scripts) {
    const text = await (await fetch(src)).text();
    const found = text.match(/assets\/editor\.worker-[\w-]+\.js/);
    if (found) {
      results.editor = await started(new Worker(`/${found[0]}`, { type: "module" }));
      break;
    }
  }
  return results;
});
if (workers.blob !== "ok") throw new Error("a blob worker was refused");
if (workers.editor === "error") throw new Error("the editor worker was refused");

// Interactive notebook output runs its inline script in the output frame.
const ran = await page.evaluate(
  () =>
    new Promise((resolve) => {
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.src = "/output-frame.html";
      window.addEventListener("message", (event) => {
        if (event.source !== frame.contentWindow) return;
        if (event.data?.lakespaceFrameReady) {
          frame.contentWindow.postMessage(
            { lakespaceFramePage: "<!doctype html><script>parent.postMessage({smoke:'ran'},'*')</script>" },
            "*",
          );
        } else if (event.data?.smoke) {
          resolve(event.data.smoke);
        }
      });
      setTimeout(() => resolve("timeout"), 10_000);
      document.body.appendChild(frame);
    }),
);
if (ran !== "ran") throw new Error(`interactive output did not run (${ran})`);

await browser.close();
if (violations.length) {
  console.error(violations.join("\n"));
  // Minified bundles are one line: show the code around each violation.
  for (const violation of violations) {
    const at = /at (http\S+\.js):(\d+):(\d+)$/.exec(violation);
    if (!at) continue;
    const lines = (await (await fetch(at[1])).text()).split("\n");
    const line = lines[Number(at[2]) - 1] ?? "";
    const column = Number(at[3]);
    console.error(`  ${at[1]}: …${line.slice(Math.max(0, column - 200), column + 120)}…`);
  }
  throw new Error(`${violations.length} Content-Security-Policy violation(s)`);
}
console.log(`frontend smoke passed (editor worker: ${workers.editor ?? "not found"})`);
