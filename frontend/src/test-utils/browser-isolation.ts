import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { cleanup } from "vitest-browser-react";

// A Vitest browser worker reuses one Playwright page for successive files.
// Each file gets a fresh iframe with fresh JS globals, but the page keeps the
// previous file's storage, its CDP media emulation (forced colours, reduced
// motion, colour scheme), the viewport a test set and the keyboard's pressed keys. A file that timed out
// before its own `finally` would hand those to whichever file runs next.
localStorage.clear();
sessionStorage.clear();
for (const cookie of document.cookie.split(";")) {
  const name = cookie.split("=", 1)[0].trim();
  if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
}

type CdpSession = { send(method: string, params?: object): Promise<unknown> };

async function resetPageState() {
  // The Playwright provider's CDP session; its typing is declared only by the
  // provider package, which would also change the global timer types.
  await (cdp() as unknown as CdpSession).send("Emulation.setEmulatedMedia", { media: "", features: [] });
  await userEvent.cleanup();
  // Vitest's default browser viewport.
  await page.viewport(414, 896);
}

async function clearStores() {
  const databases = (await indexedDB.databases?.()) ?? [];
  await Promise.all(
    databases.map(
      ({ name }) =>
        new Promise<void>((resolve) => {
          if (!name) return resolve();
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => resolve();
        }),
    ),
  );
  if ("caches" in globalThis) {
    await Promise.all((await caches.keys()).map((key) => caches.delete(key)));
  }
}

beforeAll(async () => {
  await resetPageState();
  await clearStores();
});

afterEach(async () => {
  await cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await resetPageState();
});
