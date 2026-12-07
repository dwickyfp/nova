import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "vitest-browser-react";
import { page } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/styles/index.css";
import type { ArtifactEditorProps } from "../../editor-contract";
import { SheetTableView } from "./sheet-table-view";

afterEach(async () => {
  await cleanup();
  vi.useRealTimers();
});

const stores = [["Tunjungan Plaza", "Rp 1.42B", 0.3], ["Galaxy Mall", "Rp 0.88B", 0.28], ["Grand Indonesia", "Rp 1.38B", 0.35], ["Kota Kasablanka", "Rp 1.02B", 0.33]] as const;
const cells: Record<string, { value: string | number; format?: "percent" }> = { A1: { value: "Store" }, B1: { value: "Revenue" }, C1: { value: "Margin %" } };
stores.forEach(([name, revenue, margin], i) => {
  cells[`A${i + 2}`] = { value: name };
  cells[`B${i + 2}`] = { value: revenue };
  cells[`C${i + 2}`] = { value: margin, format: "percent" };
});

function props(region: Partial<ArtifactEditorProps<"sheet">["region"]> = {}, onProposeChange = vi.fn(async () => ({ status: "applied" }))) {
  return {
    artifact: { artifact_id: "s", kind: "sheet", title: "Q4 store P&L" },
    revision: { artifact_id: "s", revision: 13, actor: { type: "person" }, summary: "", created_at: "", run_id: null,
      content: { kind: "sheet", schema: "sheet/1", bindings: [], body: { unit: "", decimals: 1, sheets: [{ sheet_id: "s1", name: "Q4 by store", columns: [150, 100, 100], row_count: 5, header_rows: [1], cells }] } } },
    readOnly: false,
    layout: "phone",
    region: { region: null, marking: false, mark: vi.fn(), ask: vi.fn(), clear: vi.fn(), confined: false, ...region },
    onSelectionChange: vi.fn(),
    onProposeChange,
    viewer: { principal: "dwicky", display_name: "Dwicky F.", initials: "DF" },
  } as unknown as ArtifactEditorProps<"sheet">;
}

const touch = (type: string, el: Element, dy = 20) => {
  const box = el.getBoundingClientRect();
  el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch", pointerId: 3, isPrimary: true, clientX: box.x + 40, clientY: box.y + dy }));
};
const rowsOf = () => [...document.querySelectorAll("tr[data-row]")];

it("reads the sheet as a card with a sticky first column on a phone (M18)", async () => {
  await page.viewport(390, 700);
  const screen = await render(<QueryClientProvider client={new QueryClient()}><div className="flex h-[600px] w-[390px] flex-col"><SheetTableView {...props()} /></div></QueryClientProvider>);
  await expect.element(screen.getByText("Sheet · v13 · Q4 by store")).toBeVisible();
  expect(rowsOf()).toHaveLength(4);
  expect(getComputedStyle(document.querySelector("tbody td")!).position).toBe("sticky");
});

it("marks rows with a touch and hold and asks Astro about them (M19)", async () => {
  await page.viewport(390, 700);
  const ask = vi.fn();
  const screen = await render(<QueryClientProvider client={new QueryClient()}><div className="flex h-[600px] w-[390px] flex-col"><SheetTableView {...props({ ask })} /></div></QueryClientProvider>);
  await expect.element(screen.getByText("Grand Indonesia")).toBeVisible();
  touch("pointerdown", rowsOf()[1]);
  await new Promise((resolve) => setTimeout(resolve, 520));
  touch("pointermove", rowsOf()[3]);
  touch("pointerup", rowsOf()[3]);
  await expect.element(screen.getByRole("toolbar", { name: "Marked area A3:C5" })).toBeVisible();
  await expect.element(screen.getByText("A3:C5 · 3 stores")).toBeVisible();
  await screen.getByRole("button", { name: "Ask Astro" }).click();
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ label: "A3:C5", detail: "3 stores", anchor: { type: "cells", sheet: "s1", range: "A3:C5" } }));
  expect(screen.getByRole("toolbar").query()).toBeNull();
});

it("lets a moving finger scroll instead of marking", async () => {
  await page.viewport(390, 700);
  const screen = await render(<QueryClientProvider client={new QueryClient()}><div className="flex h-[600px] w-[390px] flex-col"><SheetTableView {...props()} /></div></QueryClientProvider>);
  await expect.element(screen.getByText("Galaxy Mall")).toBeVisible();
  touch("pointerdown", rowsOf()[0]);
  touch("pointermove", rowsOf()[0], 34);
  await new Promise((resolve) => setTimeout(resolve, 520));
  touch("pointerup", rowsOf()[0], 34);
  expect(screen.getByRole("toolbar").query()).toBeNull();
  expect(document.querySelector("[data-testid=held-area]")).toBeNull();
});

it("comments on the marked rows (M19)", async () => {
  await page.viewport(390, 700);
  const propose = vi.fn(async () => ({ status: "applied" }));
  const screen = await render(<QueryClientProvider client={new QueryClient()}><div className="flex h-[600px] w-[390px] flex-col"><SheetTableView {...props({}, propose)} /></div></QueryClientProvider>);
  await expect.element(screen.getByText("Galaxy Mall")).toBeVisible();
  touch("pointerdown", rowsOf()[0]);
  await new Promise((resolve) => setTimeout(resolve, 520));
  touch("pointerup", rowsOf()[0]);
  await screen.getByRole("button", { name: "Comment" }).click();
  await expect.element(screen.getByRole("dialog", { name: "Comment on A2:C2" })).toBeVisible();
  await screen.getByRole("textbox", { name: "Comment" }).fill("Check this store");
  await screen.getByRole("button", { name: "Comment" }).click();
  await vi.waitFor(() => expect(propose).toHaveBeenCalled());
  const [operations, summary] = propose.mock.calls[0] as unknown as [{ patches: { op: string; path: string; value: { cell: string; body: string }[] }[] }[], string];
  expect(summary).toBe("Commented on A2:C2");
  expect(JSON.stringify(operations)).toContain("A2:C2: Check this store");
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
});
