import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import { PhoneSqlFile } from "./phone-sql-file";
import type { QueryResponse } from "./types";

const SOURCE = `-- Net revenue by region
SELECT region_name,
       SUM(amount) AS revenue
FROM sales_db.orders
GROUP BY region_name;`;

const result = {
  success: true,
  columns: ["region_name", "revenue"],
  column_types: ["VARCHAR", "DECIMAL(18,2)"],
  rows: [
    ["North America", 4812330],
    ["Europe", 3904118.5],
  ],
  row_count: 2,
  affected_rows: 0,
  elapsed_ms: 184,
  original_sql: SOURCE,
  executed_sql: SOURCE,
  warnings: [],
} as unknown as QueryResponse;

async function setup(overrides: Partial<Parameters<typeof PhoneSqlFile>[0]> = {}) {
  const props = {
    title: "orders_by_region.sql",
    subtitle: "Sales · ANALYST · sales_db",
    source: SOURCE,
    result,
    ranAt: null,
    running: false,
    readOnly: false,
    errorView: null,
    onBack: vi.fn(),
    onEdit: vi.fn(),
    onRun: vi.fn(),
    onRunAll: vi.fn(),
    onLines: vi.fn(),
    more: [],
    ...overrides,
  };
  await render(<PhoneSqlFile {...props} />);
  return props;
}

const line = (n: number) => document.querySelector<HTMLElement>(`[data-line="${n}"]`)!;

function rightClick(n: number) {
  const box = line(n).getBoundingClientRect();
  line(n).dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 60, clientY: box.top + 8 }),
  );
}

describe("PhoneSqlFile (P5, P6)", () => {
  it("shows the file to read, one result row per card, and the pinned run bar", async () => {
    const props = await setup();
    await expect.element(page.getByRole("heading", { name: "orders_by_region.sql" })).toBeVisible();
    await expect.element(page.getByText("Sales · ANALYST · sales_db")).toBeVisible();
    expect(document.querySelectorAll("[data-line]")).toHaveLength(5);
    await expect.element(page.getByText("2 rows · 184 ms")).toBeVisible();
    await expect.element(page.getByText("Row 1 of 2")).toBeVisible();
    await expect.element(page.getByText("4,812,330.00")).toBeVisible();
    await page.getByRole("button", { name: "Next row" }).click();
    await expect.element(page.getByText("Row 2 of 2")).toBeVisible();
    await expect.element(page.getByText("Europe")).toBeVisible();
    await page.getByRole("radio", { name: "Table" }).click();
    await expect.element(page.getByRole("table", { name: "Result rows" })).toBeVisible();
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await page.getByRole("button", { name: "Run all" }).click();
    await page.getByRole("button", { name: "Edit" }).click();
    expect(props.onRun).toHaveBeenCalledOnce();
    expect(props.onRunAll).toHaveBeenCalledOnce();
    expect(props.onEdit).toHaveBeenCalledOnce();
  });

  it("selects lines by right-click (as a long-press does) and acts on them", async () => {
    const props = await setup();
    rightClick(2);
    await expect.element(page.getByRole("menu", { name: "Selected line 2" })).toBeVisible();
    await expect.element(page.getByText("Attach line 2 to a chat")).toBeVisible();
    await page.getByRole("menuitem", { name: "Copy" }).click();
    expect(props.onLines).toHaveBeenCalledWith("copy", [2, 2]);
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  });

  it("extends the selection by holding and dragging", async () => {
    const props = await setup();
    const from = line(2).getBoundingClientRect();
    const to = line(4).getBoundingClientRect();
    const fire = (type: string, target: Element, y: number) =>
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: from.left + 60, clientY: y }));
    fire("pointerdown", line(2), from.top + 8);
    await new Promise((resolve) => setTimeout(resolve, 600));
    fire("pointermove", line(4), to.top + 8);
    fire("pointerup", line(4), to.top + 8);
    await expect.element(page.getByText("Attach lines 2–4 to a chat")).toBeVisible();
    await page.getByRole("menuitem", { name: "Run selection" }).click();
    expect(props.onLines).toHaveBeenCalledWith("run", [2, 4]);
  });

  it("keeps a read-only file's text as it is", async () => {
    await setup({ readOnly: true });
    rightClick(3);
    await expect.element(page.getByRole("menuitem", { name: "Comment out" })).toBeDisabled();
    await expect.element(page.getByRole("menuitem", { name: "Format selection" })).toBeDisabled();
    await expect.element(page.getByRole("menuitem", { name: "Ask Astro" })).toBeEnabled();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  });
});
