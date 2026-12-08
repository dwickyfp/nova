import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { RunOptionsMenuContent } from "./run-options-menu";

function show(overrides: Partial<Parameters<typeof RunOptionsMenuContent>[0]> = {}) {
  const props = {
    hasSelection: false,
    rowLimit: 1_000,
    onRun: vi.fn(),
    onRunAll: vi.fn(),
    onExplain: vi.fn(),
    onRowLimit: vi.fn(),
    ...overrides,
  };
  render(
    <DropdownMenu open>
      <DropdownMenuTrigger>More ways to run</DropdownMenuTrigger>
      <RunOptionsMenuContent {...props} />
    </DropdownMenu>,
  );
  return props;
}

describe("RunOptionsMenuContent", () => {
  it("offers Explain plan and no Estimate cost", async () => {
    const props = show();
    await expect.element(page.getByRole("menuitem", { name: /Explain plan/ })).toBeVisible();
    await expect.element(page.getByText("Estimate cost")).not.toBeInTheDocument();
    const items = page.getByRole("menuitem").elements().map((item) => item.textContent);
    expect(items).toEqual(["Run statement⌘↵", "Run all⇧⌘↵", "Run selection⌥↵", "Explain plan⌘E"]);
    await page.getByRole("menuitem", { name: /Explain plan/ }).click();
    expect(props.onExplain).toHaveBeenCalledOnce();
  });

  it("marks the chosen row limit and disables Run selection without a selection", async () => {
    show({ rowLimit: null });
    await expect.element(page.getByRole("menuitemradio", { name: /No limit/ })).toHaveAttribute("aria-checked", "true");
    await expect.element(page.getByRole("menuitem", { name: /Run selection/ })).toHaveAttribute("aria-disabled", "true");
  });
});
