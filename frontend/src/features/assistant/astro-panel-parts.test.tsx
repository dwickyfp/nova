import { page } from "vitest/browser";
import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { adoptDraftMode, approvalModeFor, setApprovalMode } from "./approval-mode";
import { AssistantComposer } from "./assistant-composer";
import { AssistantEmptyState } from "./assistant-empty-state";
import { formatCell, AstroResultGrid } from "./astro-result-grid";
import { SHOW_ATTACHMENT_EVENT, type AttachedQuery } from "./query-attach";
import { surfaceDetailOf } from "./surface-detail";
import { formatSeconds, reasoningLines, ThinkingBlock } from "./thinking-block";
import { foldsIntoGroup, ToolGroup } from "./tool-group";
import type { TranscriptMessage } from "./use-assistant-transcript";

const NOW = Date.parse("2026-12-01T07:30:00Z");

function tool(id: string, status: string, extra: Partial<TranscriptMessage> = {}): TranscriptMessage {
  return {
    id,
    message_id: id,
    role: "tool",
    content: "",
    started_at: NOW,
    ended_at: NOW + 1800,
    tool_call: {
      tool_call_id: id,
      tool_name: "query_execute",
      sql_preview: "SELECT 1",
      classification: "read_only",
      status,
      result_summary: null,
      error: null,
      purpose: `purpose ${id}`,
    },
    ...extra,
  } as TranscriptMessage;
}

function withClient(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

describe("formatSeconds", () => {
  it("keeps a tenth under ten seconds, whole seconds after, then minutes", () => {
    expect(formatSeconds(200)).toBe("0.2 s");
    expect(formatSeconds(1800)).toBe("1.8 s");
    expect(formatSeconds(12_000)).toBe("12 s");
    expect(formatSeconds(64_000)).toBe("1 min 4 s");
  });
});

describe("ThinkingBlock", () => {
  const message = {
    id: "a1",
    role: "activity",
    content: "",
    started_at: NOW - 12_000,
    ended_at: NOW,
    activity_steps: [
      { phase: "plan", text: "Check the finance definition." },
      { phase: "act", text: "Using query_execute" },
    ],
  } as unknown as TranscriptMessage;

  it("leaves tool steps out of the reasoning", () => {
    expect(reasoningLines(message)).toEqual(["Check the finance definition."]);
  });

  it("folds to 'Thought for 12 s' when done and opens on click", async () => {
    const screen = await render(<ThinkingBlock message={message} turnRunning={false} />);
    const toggle = screen.getByRole("button", { name: "Thought for 12 s" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect.element(screen.getByText("Check the finance definition.")).toBeVisible();
  });

  it("reads 'Thinking' with the reasoning open while live", async () => {
    const live = { ...message, ended_at: undefined } as TranscriptMessage;
    const screen = await render(<ThinkingBlock message={live} turnRunning />);
    await expect.element(screen.getByRole("button", { name: /^Thinking/ })).toHaveAttribute("aria-expanded", "true");
  });
});

describe("tool group", () => {
  it("folds two or more finished read-only calls of one tool", () => {
    expect(foldsIntoGroup([tool("q1", "done"), tool("q2", "done")])).toBe(true);
    expect(foldsIntoGroup([tool("q1", "done")])).toBe(false);
    expect(foldsIntoGroup([tool("q1", "done"), tool("q2", "running")])).toBe(false);
  });

  it("names the expanded desktop run and sums the time", async () => {
    await page.viewport(1440, 900);
    const screen = await render(<ToolGroup calls={[tool("q1", "done"), tool("q2", "done")]} />);
    await expect.element(screen.getByText("Ran 2 queries")).toBeInTheDocument();
    await expect.element(screen.getByText("3.6 s")).toBeInTheDocument();
    await expect.element(screen.getByText("purpose q2")).toBeInTheDocument();
  });
});

describe("approval mode", () => {
  it("asks by default and is kept per thread", () => {
    expect(approvalModeFor("t-a")).toBe("need_approval");
    setApprovalMode("t-a", "always_allow_read_only");
    expect(approvalModeFor("t-a")).toBe("always_allow_read_only");
    expect(approvalModeFor("t-b")).toBe("need_approval");
  });

  it("hands a new chat's choice to the thread it creates, once", () => {
    setApprovalMode(null, "always_allow_read_only");
    expect(adoptDraftMode("t-new")).toBe("always_allow_read_only");
    expect(approvalModeFor(null)).toBe("need_approval");
  });
});

describe("result grid", () => {
  it("lines a numeric column up on its decimals", () => {
    expect(formatCell(3741880, 2)).toBe("3,741,880.00");
    expect(formatCell("4610204.1")).toBe("4,610,204.10");
    expect(formatCell(null)).toBe("NULL");
  });

  it("pads every row of a column that has decimals", async () => {
    const screen = await render(
      <AstroResultGrid columns={["REGION", "REVENUE"]} rows={[["North America", 4610204.1], ["Europe", 3741880]]} />,
    );
    await expect.element(screen.getByText("3,741,880.00")).toBeInTheDocument();
  });
});

describe("surfaceDetailOf", () => {
  it("reads the schema, the editor's lines and when it was saved", () => {
    const detail = surfaceDetailOf(
      {
        database: "default_catalog",
        schema: "sales_db",
        appContext: {
          version: 1,
          surface: { id: "workspace.sql", route: "/workspaces" },
          capabilities: [],
          editor: { text: "SELECT 1\nFROM t\n", dirty: false },
          view: { summary: { savedAt: new Date(NOW - 2 * 60_000).toISOString() } },
        },
      },
      NOW,
    );
    expect(detail).toBe("sales_db · 3 lines · saved 2 min ago");
  });

  it("says when the file has unsaved changes", () => {
    const detail = surfaceDetailOf(
      {
        schema: "sales_db",
        appContext: {
          version: 1,
          surface: { id: "workspace.sql", route: "/workspaces" },
          capabilities: [],
          editor: { text: "SELECT 1", dirty: true },
        },
      },
      NOW,
    );
    expect(detail).toBe("sales_db · 1 line · unsaved changes");
  });
});

describe("AssistantEmptyState", () => {
  it("promises to ask before running anything in the default mode", async () => {
    const screen = await render(<AssistantEmptyState activeRole="ANALYST" activeThreadId="t-intro" />);
    await expect.element(screen.getByText(/I ask before running anything\.$/)).toBeInTheDocument();
  });

  it("promises to ask before changes once read-only queries are allowed", async () => {
    setApprovalMode("t-allow", "always_allow_read_only");
    const screen = await render(<AssistantEmptyState activeRole="ANALYST" activeThreadId="t-allow" />);
    await expect.element(screen.getByText(/I ask before changing anything\.$/)).toBeInTheDocument();
  });

  it("stops after the context card while the person composes", async () => {
    const screen = await render(
      <AssistantEmptyState
        onSendMessage={vi.fn()}
        surfaceTitle="orders_by_region.sql"
        suggestedActions={[{ label: "Explain this SQL", prompt: "Explain", icon: "file-code" }]}
        short
      />,
    );
    await expect.element(screen.getByText("Looking at orders_by_region.sql")).toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("Try asking");
  });
});

describe("AssistantComposer query chip", () => {
  const attachment: AttachedQuery = {
    id: "att-1",
    sql: "SELECT r.region_name\nFROM sales_db.orders o",
    tabId: "f-orders",
    fileName: "orders_by_region.sql",
    database: "default_catalog",
    schema: "sales_db",
    role: "ANALYST",
    startLine: 2,
    endLine: 3,
    createdAt: NOW,
  } as AttachedQuery;

  it("previews the attached SQL and shows it in the editor", async () => {
    const shown = vi.fn();
    window.addEventListener(SHOW_ATTACHMENT_EVENT, shown);
    const screen = await render(
      withClient(<AssistantComposer onSendMessage={vi.fn()} attachments={[attachment]} astroThreadId={null} />),
    );
    await screen.getByRole("group", { name: "Attached queries" }).getByText("orders_by_region.sql").hover();
    await expect.element(screen.getByRole("tooltip")).toHaveTextContent("ANALYST · sales_db");
    await expect.element(screen.getByText("Sent with your message")).toBeVisible();
    await screen.getByRole("button", { name: "Show in editor" }).click();
    expect(shown).toHaveBeenCalledTimes(1);
    expect((shown.mock.calls[0][0] as CustomEvent).detail).toEqual({ tabId: "f-orders", sql: attachment.sql });
    window.removeEventListener(SHOW_ATTACHMENT_EVENT, shown);
  });

  it("reports composing while something is attached", async () => {
    const onComposingChange = vi.fn();
    await render(
      withClient(
        <AssistantComposer onSendMessage={vi.fn()} attachments={[attachment]} onComposingChange={onComposingChange} />,
      ),
    );
    await vi.waitFor(() => expect(onComposingChange).toHaveBeenLastCalledWith(true));
  });
});
