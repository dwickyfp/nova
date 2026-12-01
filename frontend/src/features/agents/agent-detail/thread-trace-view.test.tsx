import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { cleanup, render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/styles/index.css";
import { ThreadTraceView } from "./thread-trace-view";

const TRACE = {
  thread_id: "thread-1",
  title: "Revenue by category",
  user_name: "nova_admin",
  agent_id: "agent-1",
  created_at: "2026-09-21T10:00:00Z",
  updated_at: "2026-09-21T10:00:03Z",
  total_tokens: 120,
  turns: [
    {
      message_id: "user-1",
      seq: 1,
      role: "user",
      content: "Show revenue by category",
      model_name: null,
      prompt_tokens: null,
      completion_tokens: null,
      total_tokens: null,
      created_at: "2026-09-21T10:00:00Z",
      steps: [],
      instructions: null,
    },
    {
      message_id: "assistant-1",
      seq: 2,
      role: "assistant",
      content: "Electronics leads.",
      model_name: "gpt-test",
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      created_at: "2026-09-21T10:00:03Z",
      instructions: "Answer from the semantic model.",
      steps: [
        {
          kind: "runtime_decision",
          step_id: "runtime-1",
          intent: "semantic_analytics",
          harness_mode: "guided",
          selected_tools: ["semantic_query"],
          selected_skills: ["revenue-analysis"],
          semantic_model_ids: ["model-1"],
          prompt_telemetry: { platform_tokens: 120, tool_schema_tokens: 85 },
          status: "done",
          started_offset_ms: 0,
          duration_ms: 2,
        },
        {
          kind: "state",
          step_id: "state-1",
          state: "model_action",
          status: "done",
        },
        {
          kind: "provider",
          step_id: "provider-1",
          purpose: "planning",
          status: "done",
          started_offset_ms: 0,
          duration_ms: 800,
        },
        {
          kind: "tool",
          step_id: "tool-1",
          tool_call_id: "call-1",
          name: "semantic_query",
          preview: "semantic_query: revenue by category",
          arguments: { question: "revenue by category" },
          status: "done",
          evidence_id: "evidence_1",
          started_offset_ms: 810,
          duration_ms: 1200,
          trace_detail: {
            kind: "semantic_context",
            semantic_model: {
              id: "model-1",
              name: "Sales model",
              ossie_version: "0.1.1",
            },
            question: "revenue by category",
            datasets: [{ name: "orders", source: "NOVA_DEMO.orders" }],
            metrics: ["revenue"],
            generated_sql:
              "SELECT category, SUM(total) FROM NOVA_DEMO.orders GROUP BY category",
            confidence: 0.98,
            validation_warnings: [],
            generation_duration_ms: 500,
            execution_duration_ms: 700,
          },
        },
        {
          kind: "active_state",
          step_id: "active-state-1",
          state: {
            objective: "Show revenue by category",
            selected_metrics: ["revenue"],
            last_evidence: ["evidence_1"],
          },
          status: "done",
        },
        {
          kind: "text",
          content_index: 0,
          content_id: "content-0",
          text: "Electronics leads.",
        },
        {
          kind: "table",
          content_index: 1,
          content_id: "content-1",
          tool_call_id: "call-1",
          title: "Revenue by category",
          columns: ["Category", "Revenue"],
          rows: [["Electronics", 154291000]],
        },
        { kind: "answer" },
      ],
    },
    {
      message_id: "user-2",
      seq: 3,
      role: "user",
      content: "Turn it into a chart",
      model_name: null,
      prompt_tokens: null,
      completion_tokens: null,
      total_tokens: null,
      created_at: "2026-09-21T10:00:04Z",
      steps: [],
      instructions: null,
    },
    {
      message_id: "assistant-2",
      seq: 4,
      role: "assistant",
      content: "Here is the chart.",
      model_name: "gpt-test",
      prompt_tokens: 20,
      completion_tokens: 10,
      total_tokens: 30,
      created_at: "2026-09-21T10:00:05Z",
      instructions: "Answer from the semantic model.",
      steps: [
        {
          kind: "provider",
          step_id: "provider-2",
          purpose: "response",
          status: "done",
          started_offset_ms: 0,
          duration_ms: 400,
        },
        {
          kind: "text",
          content_index: 0,
          content_id: "content-2",
          text: "Here is the chart.",
        },
        { kind: "answer" },
      ],
    },
  ],
};

afterEach(async () => {
  await cleanup();
  document.documentElement.classList.remove("dark");
  vi.restoreAllMocks();
});

describe("ThreadTraceView", () => {
  it("replays structured output and links a table to its SQL trace", async () => {
    await page.viewport(1440, 520);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(TRACE), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const screen = await render(
      <QueryClientProvider client={client}>
        {/* The Observability tab gives the trace a bounded, full-height region. */}
        <div className="flex h-screen flex-col">
          <ThreadTraceView
            agentId="agent-1"
            threadId="thread-1"
            onClose={() => {}}
          />
        </div>
      </QueryClientProvider>,
    );

    await expect
      .element(screen.getByRole("cell", { name: "Electronics" }))
      .toBeInTheDocument();
    for (const pane of ["conversation", "thread", "detail"]) {
      const shell = screen.container.querySelector<HTMLElement>(
        `[data-testid="${pane}-pane-shell"]`,
      );
      expect(shell?.classList.contains("lg:flex")).toBe(true);
    }
    const header = screen.container.querySelector<HTMLElement>("header");
    const conversationSection = screen.container.querySelector<HTMLElement>(
      '[data-testid="conversation-pane-shell"] > .nova-trace-pane-content > section',
    );
    expect(header).not.toBeNull();
    expect(conversationSection).not.toBeNull();
    expect(
      Math.abs(
        (conversationSection?.getBoundingClientRect().top ?? 0) -
          (header?.getBoundingClientRect().bottom ?? 0),
      ),
    ).toBeLessThanOrEqual(1);
    const preview = screen.container.querySelector<HTMLElement>(
      '[data-testid="conversation-preview"]',
    );
    expect(preview?.classList.contains("nova-observability-preview")).toBe(
      true,
    );
    expect(window.getComputedStyle(preview!).fontSize).toBe("12px");
    expect(window.getComputedStyle(preview!).getPropertyValue("zoom")).toBe(
      "1",
    );
    await expect
      .element(
        screen
          .getByTestId("thread-pane-shell")
          .getByText("Agent turn 1", { exact: true }),
      )
      .toBeVisible();
    await expect.element(screen.getByText("Semantic context")).toBeVisible();
    await screen
      .getByTestId("thread-pane-shell")
      .getByText("Runtime routing", { exact: true })
      .click();
    await expect
      .element(
        screen
          .getByTestId("detail-pane-shell")
          .getByText("semantic_analytics", { exact: true }),
      )
      .toBeVisible();
    await expect.element(screen.getByText("revenue-analysis")).toBeVisible();
    await screen
      .getByTestId("detail-pane-shell")
      .getByRole("button", { name: /Prompt budget/ })
      .click();
    await expect
      .element(
        screen
          .getByTestId("detail-pane-shell")
          .getByText("120 tokens", { exact: true }),
      )
      .toBeVisible();

    await screen
      .getByTestId("thread-pane-shell")
      .getByText("Semantic context", { exact: true })
      .click();
    const semanticDetail = screen.getByTestId("detail-pane-shell");
    await expect
      .element(semanticDetail.getByText("Legacy planner score", { exact: true }))
      .toBeVisible();
    await expect
      .element(semanticDetail.getByText("0.98", { exact: true }))
      .toBeVisible();
    await expect
      .element(
        semanticDetail.getByText(
          "A legacy planner score is not a probability that the answer or SQL is correct.",
          { exact: true },
        ),
      )
      .toBeVisible();
    await expect
      .element(semanticDetail.getByText("Confidence", { exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(semanticDetail.getByText("98%", { exact: true }))
      .not.toBeInTheDocument();

    await screen
      .getByTestId("thread-pane-shell")
      .getByText("Semantic query", { exact: true })
      .click();
    await expect.element(screen.getByText("evidence_1")).toBeVisible();

    const conversationViewport = screen.container.querySelector<HTMLElement>(
      '[data-testid="conversation-pane-shell"] [data-slot="scroll-area-viewport"]',
    );
    const secondConversationTurn = screen.container.querySelector<HTMLElement>(
      '[data-testid="conversation-turn-2"]',
    );
    expect(conversationViewport).not.toBeNull();
    expect(secondConversationTurn).not.toBeNull();
    await screen
      .getByTestId("thread-pane-shell")
      .getByText("Agent turn 2", { exact: true })
      .click();
    await vi.waitFor(() => {
      expect(conversationViewport?.scrollTop ?? 0).toBeGreaterThan(0);
    });
    await vi.waitFor(() => {
      const viewportBounds = conversationViewport!.getBoundingClientRect();
      const turnBounds = secondConversationTurn!.getBoundingClientRect();
      expect(turnBounds.top).toBeLessThan(viewportBounds.bottom);
      expect(turnBounds.bottom).toBeGreaterThan(viewportBounds.top);
    });
    await expect
      .element(
        screen
          .getByTestId("detail-pane-shell")
          .getByText("Agent turn 2", { exact: true }),
      )
      .toBeVisible();

    const tableOutput = screen.container.querySelector<HTMLElement>(
      '[data-content-id="content-1"]',
    );
    expect(tableOutput).not.toBeNull();
    await tableOutput?.click();

    const sqlRows = screen.getByText("SQL execution", { exact: true });
    await expect.element(sqlRows.first()).toBeInTheDocument();
    await expect
      .element(screen.getByText("Generated SQL", { exact: true }))
      .toBeInTheDocument();
    await expect.element(screen.getByText("700ms").first()).toBeInTheDocument();

    await screen.getByRole("button", { name: "Collapse Conversation" }).click();
    await expect
      .element(screen.getByTestId("conversation-pane-shell"))
      .toHaveAttribute("data-collapsed", "true");
    const expandConversation = screen.getByRole("button", {
      name: "Expand Conversation",
    });
    await expect.element(expandConversation.first()).toBeInTheDocument();
    await expandConversation.first().click();
    await expect
      .element(screen.getByTestId("conversation-pane-shell"))
      .toHaveAttribute("data-collapsed", "false");
    await expect
      .element(screen.getByRole("button", { name: "Collapse Conversation" }))
      .toBeInTheDocument();

    await screen
      .getByRole("button", { name: "Collapse Thread details" })
      .click();
    await expect
      .element(screen.getByTestId("thread-pane-shell"))
      .toHaveAttribute("data-collapsed", "true");
    await screen
      .getByRole("button", { name: "Expand Thread details" })
      .first()
      .click();
    await expect
      .element(screen.getByRole("button", { name: "Collapse Thread details" }))
      .toBeInTheDocument();

    await screen
      .getByRole("button", { name: "Collapse SQL execution" })
      .click();
    await expect
      .element(screen.getByTestId("detail-pane-shell"))
      .toHaveAttribute("data-collapsed", "true");
    await screen
      .getByRole("button", { name: "Expand Trace detail" })
      .first()
      .click();
    await expect
      .element(screen.getByRole("button", { name: "Collapse SQL execution" }))
      .toBeInTheDocument();
  });

  it.each([
    { score: 0, displayed: "0", theme: "light", width: 1280 },
    { score: undefined, displayed: "Not recorded", theme: "dark", width: 320 },
  ])(
    "keeps legacy score $displayed distinct from correctness at $width px in $theme mode",
    async ({ score, displayed, theme, width }) => {
      await page.viewport(width, 760);
      document.documentElement.classList.toggle("dark", theme === "dark");
      const trace = structuredClone(TRACE);
      const semanticStep = trace.turns[1].steps.find(
        (step) => step.kind === "tool",
      );
      if (!semanticStep?.trace_detail)
        throw new Error("Missing semantic fixture");
      const recordedDetail: Record<string, unknown> = semanticStep.trace_detail;
      if (score === undefined) delete recordedDetail.confidence;
      else recordedDetail.confidence = score;
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify(trace), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const screen = await render(
        <QueryClientProvider client={client}>
          {/* The Observability tab gives the trace a bounded, full-height region. */}
          <div className="flex h-screen flex-col">
            <ThreadTraceView
              agentId="agent-1"
              threadId="thread-1"
              onClose={() => {}}
            />
          </div>
        </QueryClientProvider>,
      );
      await expect
        .element(screen.getByRole("cell", { name: "Electronics" }))
        .toBeInTheDocument();
      if (width < 1024) {
        await screen
          .getByRole("button", { name: "Thread details", exact: true })
          .click();
      }
      await screen
        .getByTestId("thread-pane-shell")
        .getByText("Semantic context", { exact: true })
        .click();
      const detail = screen.getByTestId("detail-pane-shell");
      await expect
        .element(detail.getByText("Legacy planner score", { exact: true }))
        .toBeVisible();
      const scoreLabel = detail
        .getByText("Legacy planner score", { exact: true })
        .element();
      expect(scoreLabel.nextElementSibling?.textContent).toBe(displayed);
      await expect
        .element(
          detail.getByText(
            "A legacy planner score is not a probability that the answer or SQL is correct.",
            { exact: true },
          ),
        )
        .toBeVisible();
      await expect
        .element(detail.getByText("Confidence", { exact: true }))
        .not.toBeInTheDocument();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await page.screenshot();
    },
  );

  it("accounts for the turn's time: preparation and an unrecorded planning call", async () => {
    await page.viewport(1440, 720);
    const assistant = {
      ...TRACE.turns[1],
      steps: [
        { kind: "state", step_id: "s0", state: "planning", status: "done", started_offset_ms: 1146, duration_ms: 0 },
        { kind: "reasoning", step_id: "plan-1", phase: "plan", text: "Selected actions: semantic_query", status: "done", started_offset_ms: 1146, duration_ms: 8988 },
        { kind: "runtime_decision", step_id: "rt-1", intent: "semantic_analytics", harness_mode: "guided", selected_tools: [], selected_skills: [], semantic_model_ids: [], status: "done", started_offset_ms: 10135, duration_ms: 0 },
        { kind: "reasoning", step_id: "compose-1", phase: "compose", text: "Composing from verified evidence", status: "done", started_offset_ms: 10726 },
        { kind: "provider", step_id: "prov-1", purpose: "response", status: "done", started_offset_ms: 10726, duration_ms: 1703 },
      ],
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ...TRACE, turns: [TRACE.turns[0], assistant] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const screen = await render(
      <QueryClientProvider client={client}>
        {/* The Observability tab gives the trace a bounded, full-height region. */}
        <div className="flex h-screen flex-col">
          <ThreadTraceView agentId="agent-1" threadId="thread-1" onClose={() => {}} />
        </div>
      </QueryClientProvider>,
    );
    const row = (name: string) =>
      screen.getByRole("button", { name: new RegExp(`^${name}`) });
    // The planning call had no provider step of its own; it is still shown.
    await expect.element(row("LLM planning")).toHaveTextContent("9.0s");
    await expect.element(row("Preparation")).toHaveTextContent("1.1s");
    await expect.element(row("LLM response generation")).toHaveTextContent("1.7s");
    // The compose phase the response call covers is not a second row.
    expect(screen.getByText("Composing from verified evidence").elements()).toHaveLength(0);
  });
});
