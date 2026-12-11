import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { PhoneToolCard } from "./phone-tool-card";
import type { ToolCallView } from "./types";

const finance: ToolCallView = {
  tool_name: "query_execute",
  sql_preview: "SELECT cost_center, SUM(amount) AS spend\nFROM finance_db.gl_entries\nGROUP BY cost_center;",
  classification: "read_only",
  status: "pending",
  chat_sources: ["finance_db"],
};

describe("PhoneToolCard", () => {
  it("names a query step 'Query data' and says how it ended", async () => {
    const screen = await render(
      <PhoneToolCard toolCall={{ ...finance, status: "done", chat_sources: null }} role="ANALYST" startedAt={0} endedAt={800} />,
    );
    await expect.element(screen.getByText("Query data")).toBeVisible();
    await expect.element(screen.getByText("Done · 800 ms")).toBeVisible();
  });

  it("asks in a sheet and can allow the source for the rest of the chat", async () => {
    const onDecide = vi.fn();
    const screen = await render(
      <PhoneToolCard toolCall={finance} toolCallId="c1" onDecide={onDecide} role="ANALYST" />,
    );
    await expect.element(screen.getByRole("dialog", { name: "Allow Astro to read finance_db?" })).toBeVisible();
    await expect.element(screen.getByText("As ANALYST · reads 1 table · changes nothing")).toBeVisible();
    await screen.getByRole("button", { name: "Allow for this chat" }).click();
    expect(onDecide).toHaveBeenCalledWith({ toolCallId: "c1", decision: "approve", forChat: true });
  });

  it("offers only Allow once and Deny for a change to data", async () => {
    const onDecide = vi.fn();
    const screen = await render(
      <PhoneToolCard
        toolCall={{ ...finance, classification: "destructive", sql_preview: "DELETE FROM finance_db.gl_entries", chat_sources: null }}
        toolCallId="c2"
        onDecide={onDecide}
        role="ANALYST"
      />,
    );
    await expect.element(screen.getByRole("dialog", { name: "Allow this action?" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Allow for this chat" }).query()).toBeNull();
    await screen.getByRole("button", { name: "Deny" }).click();
    expect(onDecide).toHaveBeenCalledWith({ toolCallId: "c2", decision: "deny" });
  });
});
