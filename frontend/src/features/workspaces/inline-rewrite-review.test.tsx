import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { buildRewriteHunks, type ProposedRewrite } from "@/features/assistant/query-attach";
import { InlineRewriteReview } from "./inline-rewrite-review";
import { reviewLines } from "./rewrite-blocks";

const BEFORE = `SELECT r.region_name,
       COUNT(DISTINCT o.order_id) AS orders
FROM sales_db.orders o
WHERE o.order_date >= '2026-07-01'
GROUP BY r.region_name;`;
const AFTER = BEFORE.replace("COUNT(DISTINCT o.order_id)", "COUNT(o.order_id)").replace(
  "WHERE o.order_date >= '2026-07-01'",
  "WHERE o.order_date >= '2026-07-01'\n  AND o.order_date <  '2026-10-01'",
);

function proposal(): ProposedRewrite {
  return {
    attachmentId: "a",
    tabId: "t",
    sourceContent: BEFORE,
    sql: AFTER,
    hunks: buildRewriteHunks(BEFORE, AFTER),
    sourceMessageId: "astro-1",
  };
}

describe("reviewLines", () => {
  it("lists the whole file with both line numbers and each change in place", () => {
    const rows = reviewLines(proposal());
    expect(rows.map((row) => [row.kind, row.old ?? null, row.new ?? null])).toEqual([
      ["context", 1, 1],
      ["removed", 2, null],
      ["added", null, 2],
      ["context", 3, 3],
      ["context", 4, 4],
      ["added", null, 5],
      ["context", 5, 6],
    ]);
    // The one-line replacement marks what changed on its removed line.
    const removed = rows[1];
    expect(removed.text.slice(...removed.changed!)).toBe("DISTINCT ");
    // Reject and Accept sit on the first line of each change.
    expect(rows.filter((row) => row.first).map((row) => row.kind)).toEqual(["removed", "added"]);
  });

  it("shows a rejected change as the current lines and an accepted one as the new lines", () => {
    const rows = reviewLines(proposal(), { 0: "rejected", 1: "accepted" });
    expect(rows.every((row) => row.kind === "context")).toBe(true);
    expect(rows.map((row) => row.text)).toEqual([...BEFORE.split("\n").slice(0, 4), "  AND o.order_date <  '2026-10-01'", "GROUP BY r.region_name;"]);
  });
});

describe("InlineRewriteReview", () => {
  it("applies only the changes the person accepted, once every change is decided", async () => {
    const onAccept = vi.fn();
    const onRejectAll = vi.fn();
    const screen = await render(<InlineRewriteReview rewrite={proposal()} onAccept={onAccept} onRejectAll={onRejectAll} />);
    await expect.element(screen.getByText("Astro suggested 2 changes")).toBeVisible();
    await expect.element(screen.getByText("+2")).toBeVisible();
    await expect.element(screen.getByText("−1")).toBeVisible();
    await expect.element(screen.getByText("1 of 2")).toBeVisible();

    await screen.getByRole("button", { name: "Reject change 1" }).click();
    expect(onAccept).not.toHaveBeenCalled();
    await expect.element(screen.getByText("2 of 2")).toBeVisible();
    await screen.getByRole("button", { name: "Accept change 2" }).click();
    expect(onAccept).toHaveBeenCalledWith([1]);
    expect(onRejectAll).not.toHaveBeenCalled();
  });

  it("Accept all applies every change and Reject all applies none", async () => {
    const onAccept = vi.fn();
    const onRejectAll = vi.fn();
    const screen = await render(<InlineRewriteReview rewrite={proposal()} onAccept={onAccept} onRejectAll={onRejectAll} />);
    await screen.getByRole("button", { name: "Accept all" }).click();
    expect(onAccept).toHaveBeenCalledWith([0, 1]);
    await screen.getByRole("button", { name: "Reject all" }).click();
    expect(onRejectAll).toHaveBeenCalledTimes(1);
  });
});
