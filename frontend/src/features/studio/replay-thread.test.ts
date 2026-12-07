import { describe, expect, it } from "vitest";
import { replayThread } from "./studio-transcript";

import type { AgentMessage } from "@/features/agents/api";

/**
 * Rebuilding a transcript from a stored thread.
 *
 * The live transcript comes from SSE frames; this path rebuilds the same shape
 * from the trace, which is what makes a reopened conversation show its work.
 * The cases worth pinning: a user message opens a turn, the assistant message
 * fills it, and every recorded step kind lands somewhere visible.
 */

const user = (content: string): AgentMessage => ({
  message_id: "u1",
  role: "user",
  content,
  created_at: "2026-01-01T00:00:00",
});

const assistant = (
  content: string,
  steps: AgentMessage["steps"],
  extra: Partial<AgentMessage> = {},
): AgentMessage => ({
  message_id: "a1",
  role: "assistant",
  content,
  created_at: "2026-01-01T00:00:01",
  steps,
  ...extra,
});

describe("replayThread", () => {
  it.each(["cancelled", "error", "interrupted", "unexpected_tool_call", "context_overflow", "budget_exceeded"] as const)(
    "restores a persisted %s outcome even before any answer text",
    (reason) => {
      const [restored] = replayThread([
        user("Question"),
        assistant("", [{ kind: "turn_outcome", finish_reason: reason }]),
      ]);
      expect(restored.state).toBe(reason === "cancelled" ? "cancelled" : "error");
      expect(restored.stopReason).toBe(reason);
      expect(restored.messageId).toBe("a1");
    },
  );
  it("restores a question back to the user as a finished answer", () => {
    const [restored] = replayThread([
      user("Berapa received units Oktober 2026?"),
      assistant("Operasional.ReceivedUnits atau Persediaan.ReceivedUnits?", [
        { kind: "turn_outcome", finish_reason: "clarification" },
      ]),
    ]);
    expect(restored.state).toBe("done");
    expect(restored.stopReason).toBeUndefined();
  });
  it("opens a turn from the question and fills it from the answer", () => {
    const turns = replayThread([
      user("How many orders?"),
      assistant("42.", []),
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0].question).toBe("How many orders?");
    expect(turns[0].answer).toBe("42.");
    expect(turns[0].state).toBe("done");
  });

  it("rebuilds reasoning rows as settled, never spinning", () => {
    const turns = replayThread([
      user("q"),
      assistant("a", [
        { kind: "reasoning", phase: "plan", text: "Understanding the request" },
        {
          kind: "reasoning",
          phase: "act",
          text: "Reasoning about the next step",
        },
      ]),
    ]);
    expect(turns[0].steps).toHaveLength(2);
    expect(turns[0].steps.every((s) => s.status === "done")).toBe(true);
    // The narration is preserved as the row's body, as it is live.
    expect(turns[0].steps[1].body).toBe("Reasoning about the next step");
  });

  it("rebuilds a tool row with its redacted SQL", () => {
    const turns = replayThread([
      user("q"),
      assistant("a", [
        {
          kind: "tool",
          name: "query_execute",
          preview: "SELECT 1",
          arguments: {},
          status: "done",
        },
      ]),
    ]);
    expect(turns[0].steps[0]).toMatchObject({
      kind: "tool",
      label: "query_execute",
      status: "done",
      preview: "SELECT 1",
    });
  });

  it("rebuilds the result blocks, not just the prose", () => {
    const turns = replayThread([
      user("q"),
      assistant("a", [
        {
          kind: "table",
          title: "Omzet per SKU",
          columns: ["sku", "omzet"],
          rows: [["D. COKLAT 12", 3123]],
        },
        { kind: "chart", tool_call_id: "c1", chart_spec: '{"mark":"bar"}' },
        { kind: "citation", citations: [{ title: "Semantic model" }] },
      ]),
    ]);
    expect(turns[0].blocks.tables).toHaveLength(1);
    expect(turns[0].blocks.tables[0].block.title).toBe("Omzet per SKU");
    expect(turns[0].blocks.charts).toHaveLength(1);
    expect(turns[0].blocks.citations).toHaveLength(1);
  });

  it("replays registry components in their place, and leaves out ones it cannot draw", () => {
    const kpi = {
      kind: "component" as const, content_index: 1, content_id: "run:1",
      component: "KpiTiles", version: 1,
      props: { items: [{ label: "Revenue", value: 12, format: "number", aggregation: "value",
                         evidence_id: "e1", column: "revenue" }] },
    };
    const turns = replayThread([
      user("q"),
      assistant("Revenue rose.", [
        { kind: "text", content_index: 0, content_id: "run:0", text: "Revenue rose." },
        kpi,
        // A future component, or one whose props no longer match: not guessed.
        { ...kpi, content_index: 2, content_id: "run:2", component: "Sparkline" },
        { ...kpi, content_index: 3, content_id: "run:3", props: { items: [] } },
        // An old chart block still replays read-only.
        { kind: "chart", content_index: 4, content_id: "run:4", tool_call_id: "c1",
          chart_spec: '{"mark":"bar"}' },
      ]),
    ]);
    const kinds = turns[0].content.map((item) => item.type);
    expect(kinds).toEqual(["text", "component", "chart"]);
    const component = turns[0].content[1];
    expect(component.type === "component" && component.block.component).toBe("KpiTiles");
  });

  it("carries the token count and model onto the turn", () => {
    const turns = replayThread([
      user("q"),
      assistant("a", [], { total_tokens: 412, model_name: "gpt-4o" }),
    ]);
    expect(turns[0].tokens).toBe(412);
    expect(turns[0].model).toBe("gpt-4o");
  });

  it("gives each replayed turn a stable id from its message", () => {
    const turns = replayThread([user("one"), assistant("a", []), user("two")]);
    expect(turns.map((t) => t.id)).toEqual(["u1", "u1"]);
    expect(turns).toHaveLength(2);
  });

  it("opens an orphan assistant message as its own turn", () => {
    // A legacy or truncated thread can start mid-conversation. It must still
    // open, without inventing a question.
    const turns = replayThread([assistant("orphan answer", [])]);
    expect(turns).toHaveLength(1);
    expect(turns[0].question).toBe("");
    expect(turns[0].answer).toBe("orphan answer");
  });

  it("tolerates a thread whose trace is missing", () => {
    const turns = replayThread([
      { message_id: "u", role: "user", content: "q", created_at: "" },
      {
        message_id: "a",
        role: "assistant",
        content: "a",
        created_at: "",
      },
    ]);
    expect(turns[0].steps).toEqual([]);
    expect(turns[0].answer).toBe("a");
  });
});

describe("a table the role could not read (L9)", () => {
  const refusal = { object: "finance_db.gl_adjustments", role: "ANALYST", roles_with_access: ["FINANCE"] };
  const expected = { object: "finance_db.gl_adjustments", role: "ANALYST", roles: ["FINANCE"] };

  it("replays a stored tool step as Denied with its access card", () => {
    const [turn] = replayThread([
      user("Margin with GL adjustments"),
      assistant("Without GL adjustments…", [
        {
          kind: "tool",
          name: "query_execute",
          preview: "SELECT * FROM finance_db.gl_adjustments",
          arguments: {},
          status: "failed",
          error: "The database denied this query for your user.",
          access_denied: refusal,
        },
      ]),
    ]);
    const step = turn.steps.find((item) => item.kind === "tool");
    expect(step?.status).toBe("denied");
    expect(step?.access).toEqual(expected);
  });

  it("replays a protocol v2 journal the same way", () => {
    const data = (seq: number, rest: Record<string, unknown>) => ({ run_id: "run-a", seq, ...rest });
    const [turn] = replayThread([
      user("Margin with GL adjustments"),
      assistant("", [
        {
          kind: "event_journal",
          protocol_version: 2,
          events: [
            { event: "run.started", data: data(0, { protocol_version: 2, role: "ANALYST" }) },
            { event: "part.start", data: data(1, { part_id: "run-a#0", type: "tool", tool_call_id: "c1", tool_name: "query_execute", classification: "read_only" }) },
            { event: "tool.status", data: data(2, { part_id: "run-a#0", status: "failed", reason: "The database denied this query for your user.", access_denied: refusal }) },
            { event: "part.end", data: data(3, { part_id: "run-a#0", state: "error" }) },
          ],
        },
      ]),
    ]);
    const step = turn.steps.find((item) => item.kind === "tool");
    expect(step?.status).toBe("denied");
    expect(step?.access).toEqual(expected);
  });

  it("keeps a saved answer's follow-up questions from its journal (L5)", () => {
    const [turn] = replayThread([
      user("Why did refunds rise in Surabaya?"),
      assistant("Refunds doubled after the courier change.", [
        {
          kind: "event_journal",
          protocol_version: 2,
          events: [
            { event: "run.started", data: { run_id: "run-a", seq: 0, protocol_version: 2, role: "ANALYST" } },
            { event: "suggestions", data: { run_id: "run-a", seq: 1, suggestions: ["Show refunds by courier", "Compare damaged-on-arrival by city"] } },
          ],
        },
      ]),
    ]);
    expect(turn.suggestions).toEqual(["Show refunds by courier", "Compare damaged-on-arrival by city"]);
  });
});
