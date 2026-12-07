import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "vitest-browser-react";
import { page } from "vitest/browser";
import "@/styles/index.css";
import { PhoneRegionSheet } from "./region";

afterEach(async () => {
  await cleanup();
});

const region = { anchor: { type: "cells" as const, sheet: "s1", range: "A4:E7" }, label: "A4:E7", detail: "4 stores", icon: "table" as const, rect: { x: 0, y: 0, width: 0, height: 0 } };

it("asks Astro about the marked area from a bottom sheet (M20)", async () => {
  await page.viewport(390, 844);
  const onSend = vi.fn();
  const onClose = vi.fn();
  const screen = await render(<PhoneRegionSheet region={region} onClose={onClose} onSend={onSend} />);
  await expect.element(screen.getByRole("dialog", { name: "Ask Astro about this area" })).toBeVisible();
  await expect.element(screen.getByText("A4:E7 · 4 stores")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  await screen.getByRole("textbox", { name: "Ask Astro to change this area" }).fill("Flag stores below target");
  await screen.getByRole("button", { name: "Send" }).click();
  expect(onSend).toHaveBeenCalledWith({ region, prompt: "Flag stores below target" });
  await screen.getByRole("button", { name: "Explain" }).click();
  expect(onSend).toHaveBeenLastCalledWith({ region, prompt: "Explain this area." });
  await screen.getByRole("button", { name: "Remove the area" }).click();
  expect(onClose).toHaveBeenCalled();
});
