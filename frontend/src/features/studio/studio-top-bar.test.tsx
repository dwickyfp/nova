import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "vitest-browser-react";
import { createPortal } from "react-dom";
import { useEffect, useState } from "react";
import "@/styles/index.css";

vi.mock("@/context/search-provider", () => ({ useSearch: () => ({ open: false, setOpen: vi.fn() }) }));
const { StudioTopBar } = await import("./studio-top-bar");

afterEach(async () => {
  await cleanup();
});

/** A page that fills the top bar's slot once it exists, as the dashboard editor does (M15). */
function Filler() {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => setSlot(document.getElementById("page-actions")), []);
  return slot ? createPortal(<button type="button">Share</button>, slot) : null;
}

it("lets a page put its actions before Search in the medium top bar (M15)", async () => {
  const screen = await render(
    <>
      <StudioTopBar medium crumbs={["Dashboards", "Retail performance"]} identity={undefined} onIdentityChange={vi.fn()} actionSlot="page-actions" />
      <Filler />
    </>,
  );
  await expect.element(screen.getByRole("heading", { name: "Retail performance" })).toBeVisible();
  await expect.element(screen.getByText("Dashboards")).toBeVisible();
  const buttons = [...document.querySelectorAll("header button")].map((button) => button.getAttribute("aria-label") ?? button.textContent);
  expect(buttons).toEqual(["Share", "Search"]);
});
