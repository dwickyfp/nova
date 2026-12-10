import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { cleanup, render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/styles/index.css";
import { ThreadTraceView } from "./thread-trace-view";

const TRACE = {
  thread_id: "thread-1",
  title: "Revenue by category",
  user_name: "lakespace_admin",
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
            datasets: [{ name: "orders", source: "LAKESPACE_DEMO.orders" }],
            metrics: ["revenue"],
            generated_sql:
              "SELECT category, SUM(total) FROM LAKESPACE_DEMO.orders GROUP BY category",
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

function mockTrace(trace: unknown) {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(trace), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

async function renderTrace() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      {/* The Observability tab gives the trace a bounded, full-height region. */}
      <div className="flex h-screen flex-col">
        <ThreadTraceView agentId="agent-1" agentName="Revenue Analyst" threadId="thread-1" onClose={() => {}} />
      </div>
    </QueryClientProvider>,
  );
}

describe("ThreadTraceView", () => {
  it("is a pushed Chat, Steps and Detail page on a phone (P11, P11b)", async () => {
    await page.viewport(390, 764);
    mockTrace(TRACE);
    const screen = await renderTrace();
    await expect.element(screen.getByRole("tab", { name: "Steps" })).toHaveAttribute("aria-selected", "true");
    const root = screen.container.querySelector<HTMLElement>('[data-slot="thread-trace"]');
    // Over the shell: the whole viewport, no desktop panes.
    expect(root?.dataset.compact).toBeDefined();
    expect(root?.getBoundingClientRect().width).toBe(390);
    expect(screen.container.querySelector('[data-testid="conversation-pane-shell"]')).toBeNull();
    // App bar: the conversation, then who asked and the tokens.
    await expect.element(screen.getByRole("heading", { name: "Revenue by category" })).toBeVisible();
    await expect.element(screen.getByText("lakespace_admin · 120 tokens")).toBeVisible();
    // 44 px segmented control and 52 px step rows with a time.
    expect(screen.getByRole("tablist", { name: "Trace view" }).element().getBoundingClientRect().height).toBe(44);
    const routing = screen.getByRole("button", { name: /^Runtime routing/ });
    expect(routing.element().getBoundingClientRect().height).toBe(52);
    await expect.element(screen.getByRole("button", { name: /^Turn 1 of 2/ })).toBeVisible();

    // A tapped step opens Detail with its own app bar; Back returns to Steps.
    await routing.click();
    await expect.element(screen.getByRole("tab", { name: "Detail" })).toHaveAttribute("aria-selected", "true");
    await expect.element(screen.getByRole("heading", { name: "Runtime routing" })).toBeVisible();
    await expect.element(screen.getByText(/^Turn 1 · step \d+ of \d+/)).toBeVisible();
    await expect.element(screen.getByText("semantic_analytics", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Back to steps" }).click();
    await expect.element(screen.getByRole("button", { name: /^Runtime routing/ })).toHaveAttribute("aria-current", "step");

    // The turn picker switches turns.
    await screen.getByRole("button", { name: /^Turn 1 of 2/ }).click();
    await screen.getByRole("menuitem", { name: /^Turn 2/ }).click();
    await expect.element(screen.getByRole("button", { name: /^Turn 2 of 2/ })).toBeVisible();

    // Chat shows the conversation as LakeStudio draws it.
    await screen.getByRole("tab", { name: "Chat" }).click();
    await expect.element(screen.getByText("Here is the chart.")).toBeVisible();
  });

  it("replays structured output and links a table to its SQL trace", async () => {
    // Short enough that the two-turn chat overflows its pane, so selecting turn 2 has to scroll.
    await page.viewport(1440, 560);
    mockTrace(TRACE);
    const screen = await renderTrace();

    await expect
      .element(screen.getByRole("cell", { name: "Electronics" }))
      .toBeInTheDocument();
    for (const pane of ["conversation", "thread", "detail"]) {
      const shell = screen.container.querySelector<HTMLElement>(
        `[data-testid="${pane}-pane-shell"]`,
      );
      expect(shell?.classList.contains("lg:flex")).toBe(true);
    }
    // O2: the panes sit flush under the 52 px trace header; Conversation is 460 wide, Trace detail 360.
    const header = screen.container.querySelector<HTMLElement>("header");
    const conversation = screen.getByTestId("conversation-pane-shell").element();
    expect(header?.getBoundingClientRect().height).toBe(52);
    expect(
      Math.abs(conversation.getBoundingClientRect().top - (header?.getBoundingClientRect().bottom ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(conversation.getBoundingClientRect().width).toBe(460);
    expect(screen.getByTestId("detail-pane-shell").element().getBoundingClientRect().width).toBe(360);

    const thread = screen.getByTestId("thread-pane-shell");
    const detail = screen.getByTestId("detail-pane-shell");
    await expect.element(thread.getByRole("button", { name: /^Turn 1/ })).toHaveAttribute("aria-expanded", "true");
    await expect.element(thread.getByRole("button", { name: /^Turn 2/ })).toHaveAttribute("aria-expanded", "false");
    await expect.element(thread.getByText("2 traces · 400 ms")).toBeVisible();

    await thread.getByText("Runtime routing", { exact: true }).click();
    await expect.element(detail.getByText("semantic_analytics", { exact: true })).toBeVisible();
    await expect.element(detail.getByText("revenue-analysis")).toBeVisible();
    await detail.getByRole("button", { name: /Prompt budget/ }).click();
    await expect.element(detail.getByText("120 tokens", { exact: true })).toBeVisible();

    await thread.getByText("Semantic context", { exact: true }).click();
    await expect.element(detail.getByText("Planner score", { exact: true })).toBeVisible();
    await expect.element(detail.getByText("0.98", { exact: true })).toBeVisible();
    await expect
      .element(
        detail.getByText(
          "A legacy planner score is not a probability that the answer or SQL is correct.",
          { exact: true },
        ),
      )
      .toBeVisible();
    await expect.element(detail.getByText("Confidence", { exact: true })).not.toBeInTheDocument();

    // A semantic query is its context, its SQL execution and the tool call inside it.
    await thread.getByRole("button", { name: /^Tool call · semantic_query/ }).click();
    await expect.element(detail.getByText("Generated SQL", { exact: true })).toBeVisible();
    await expect.element(thread.getByRole("button", { name: /^SQL execution/ })).toHaveTextContent("700 ms");

    // The table in the answer opens the step that produced it.
    await screen.container.querySelector<HTMLElement>('[data-content-id="content-1"]')?.click();
    await expect.element(detail.getByRole("heading", { name: "SQL execution" })).toBeVisible();

    // Selecting another turn opens it in Thread details, folds the others and scrolls the chat to it.
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-testid="conversation-pane-shell"] [data-slot="scroll-area-viewport"]',
    );
    await screen.getByTestId("conversation-pane-shell").getByRole("button", { name: "Turn it into a chart" }).click();
    await expect.element(thread.getByRole("button", { name: /^Turn 2/ })).toHaveAttribute("aria-expanded", "true");
    await expect.element(thread.getByRole("button", { name: /^Turn 1/ })).toHaveAttribute("aria-expanded", "false");
    await expect.element(detail.getByText(/^Turn 2 · step 1 of 2/)).toBeVisible();
    await vi.waitFor(() => expect(viewport?.scrollTop ?? 0).toBeGreaterThan(0));

    await screen.getByRole("button", { name: "Collapse Conversation" }).click();
    await expect.element(screen.getByTestId("conversation-pane-shell")).toHaveAttribute("data-collapsed", "true");
    await expect.element(screen.getByRole("button", { name: "Turn 2", exact: true })).toHaveAttribute("aria-pressed", "true");
    await screen.getByRole("button", { name: "Expand Conversation" }).click();
    await expect.element(screen.getByTestId("conversation-pane-shell")).toHaveAttribute("data-collapsed", "false");
  });

  it("searches the trace and opens the full, read-only conversation for an auditor", async () => {
    await page.viewport(1440, 720);
    mockTrace({ ...TRACE, read_only: true });
    const screen = await renderTrace();
    const thread = screen.getByTestId("thread-pane-shell");

    // O4: matching steps stay lit, the rest dims; the arrows move through the matches.
    await screen.getByRole("button", { name: "Search in trace" }).click();
    await screen.getByRole("textbox", { name: "Search in trace" }).fill("semantic");
    await expect.element(screen.getByText("1 of 3", { exact: true })).toBeVisible();
    await expect.element(thread.getByText("3 matches")).toBeVisible();
    await screen.getByRole("button", { name: "Next match" }).click();
    await expect.element(screen.getByText("2 of 3", { exact: true })).toBeVisible();
    expect(
      screen.container.querySelectorAll('[data-testid="thread-pane-shell"] [data-match]').length,
    ).toBeGreaterThan(0);

    // O5: the conversation at full width, the auditor banner and no way to reply.
    await screen.getByRole("button", { name: "Open the full conversation" }).click();
    await expect
      .element(screen.getByText("Viewing lakespace_admin's conversation as an auditor · read only"))
      .toBeVisible();
    await expect.element(screen.getByText("Your view is recorded in Audit")).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Read only. You cannot reply in this conversation, and nothing here runs again.",
        ),
      )
      .toBeVisible();
    expect(screen.container.querySelector("textarea")).toBeNull();
    await screen.getByRole("switch", { name: "Show trace" }).click();
    await expect.element(screen.getByTestId("thread-pane-shell")).toBeInTheDocument();
  });

  it.each([
    { score: 0, displayed: "0", theme: "light", width: 1280 },
    { score: undefined, displayed: null, theme: "dark", width: 320 },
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
      // Under 640 px the trace is the P11 Steps list; a tapped step opens Detail.
      const compact = width < 640;
      if (compact) {
        await screen.getByRole("button", { name: /^Semantic context/ }).click();
      } else {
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
      }
      const detail = compact
        ? page.elementLocator(screen.container)
        : screen.getByTestId("detail-pane-shell");
      await expect.element(detail.getByText("Semantic View", { exact: true })).toBeVisible();
      // A recorded legacy score shows as a planner score with its caveat; none shows nothing.
      if (displayed === null) {
        await expect.element(detail.getByText("Planner score", { exact: true })).not.toBeInTheDocument();
      } else {
        const scoreLabel = detail.getByText("Planner score", { exact: true }).element();
        expect(scoreLabel.nextElementSibling?.textContent).toBe(displayed);
        await expect
          .element(
            detail.getByText(
              "A legacy planner score is not a probability that the answer or SQL is correct.",
              { exact: true },
            ),
          )
          .toBeVisible();
      }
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
    await expect.element(row("LLM planning")).toHaveTextContent("9.0 s");
    await expect.element(row("Preparation")).toHaveTextContent("1.1 s");
    await expect.element(row("LLM response generation")).toHaveTextContent("1.7 s");
    // The compose phase the response call covers is not a second row.
    expect(screen.getByText("Composing from verified evidence").elements()).toHaveLength(0);
  });
});
