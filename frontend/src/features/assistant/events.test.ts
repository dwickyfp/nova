import { describe, expect, it } from "vitest";
import { parseAssistantEvent, readSseFrames } from "./events";

describe("parseAssistantEvent", () => {
  it("drops event types it does not know", () => {
    expect(parseAssistantEvent("automation_proposal", JSON.stringify({ title: "Weekly expense" }))).toBeNull();
    expect(parseAssistantEvent("unknown_event", "{}")).toBeNull();
  });
  it("preserves bounded workflow provenance on both evidence event kinds", () => {
    const workflow = { mission_id: "mission-a", run_id: "child-run", root_run_id: "root-run" };
    for (const type of ["evidence_health", "evidence_envelope"]) {
      const event = { tool_call_id: "same-call", payload: { schema_version: 1 }, workflow, run_id: "root-run", sequence: 7 };
      expect(parseAssistantEvent(type, JSON.stringify(event))).toEqual({ ...event, type, tool_name: undefined });
      expect(parseAssistantEvent(type, JSON.stringify({ ...event, workflow: { ...workflow, secret: "private" } })))
        .toMatchObject({ workflow });
      expect(JSON.stringify(parseAssistantEvent(type, JSON.stringify({ ...event, workflow: { ...workflow, secret: "private" } })))).not.toContain("private");
      expect(parseAssistantEvent(type, JSON.stringify({ ...event, workflow: { mission_id: "forged" } }))).toBeNull();
      expect(parseAssistantEvent(type, JSON.stringify({ ...event, workflow: { ...workflow, run_id: 3 } }))).toBeNull();
      expect(parseAssistantEvent(type, JSON.stringify({ ...event, workflow: { mission_id: null, run_id: null, root_run_id: null } })))
        .toMatchObject({ workflow: { mission_id: null, run_id: null, root_run_id: null } });
    }
    expect(parseAssistantEvent("evidence_envelope", JSON.stringify({ tool_call_id: "legacy", payload: {} }))).toMatchObject({ type: "evidence_envelope" });
  });
  it("normalizes the earlier provenance key and rejects malformed canonical workflow", () => {
    const workflow = { mission_id: "mission-a", run_id: "run-a", root_run_id: null };
    const event = { tool_call_id: "query", payload: {}, workflow_provenance: workflow };
    expect(parseAssistantEvent("evidence_envelope", JSON.stringify(event))).toEqual({ type: "evidence_envelope", tool_call_id: "query", tool_name: undefined, payload: {}, workflow });
    expect(parseAssistantEvent("evidence_envelope", JSON.stringify({ ...event, workflow: { mission_id: "invalid" } }))).toBeNull();
  });
  it("preserves workflow projections and evidence without accepting malformed envelopes", () => {
    const mission = { mission_id: "m1", thread_id: "t1", revision: 2 };
    expect(parseAssistantEvent("mission_updated", JSON.stringify({ mission, run_id: "r1", sequence: 4 })))
      .toEqual({ type: "mission_updated", mission, run_id: "r1", sequence: 4 });
    expect(parseAssistantEvent("mission_updated", '{"mission":{"mission_id":"m1"}}')).toBeNull();
    expect(parseAssistantEvent("evidence_health", JSON.stringify({ tool_call_id: "c1", tool_name: "semantic_query", payload: { label: "limited" } })))
      .toEqual({ type: "evidence_health", tool_call_id: "c1", tool_name: "semantic_query", payload: { label: "limited" } });
    expect(parseAssistantEvent("evidence_health", '{"tool_call_id":"c1"}')).toBeNull();
    expect(parseAssistantEvent("ping", "null")).toBeNull();
    expect(parseAssistantEvent("ping", "[]")).toBeNull();
  });
  it("parses role changes and requires their security version", () => {
    expect(
      parseAssistantEvent(
        "role_changed",
        JSON.stringify({
          active_role: "marketing",
          security_context_version: 2,
        }),
      ),
    ).toEqual({
      type: "role_changed",
      active_role: "marketing",
      security_context_version: 2,
    });
    expect(
      parseAssistantEvent("role_changed", '{"active_role":"marketing"}'),
    ).toBeNull();
    expect(
      parseAssistantEvent(
        "tool_call",
        JSON.stringify({
          tool_call_id: "switch",
          tool_name: "query_execute",
          sql_preview: "USE ROLE marketing",
          classification: "session_change",
          status: "pending",
        }),
      ),
    ).toMatchObject({ payload: { classification: "session_change" } });
  });
  it("parses a text delta", () => {
    expect(
      parseAssistantEvent("text_delta", JSON.stringify({ text: "hello" })),
    ).toEqual({
      type: "text_delta",
      text: "hello",
    });
  });

  it("parses a tool call with classification and status", () => {
    const event = parseAssistantEvent(
      "tool_call",
      JSON.stringify({
        tool_call_id: "tc-1",
        tool_name: "query_execute",
        sql_preview: "SELECT 1",
        classification: "read_only",
        status: "pending",
      }),
    );
    expect(event).toEqual({
      type: "tool_call",
      payload: {
        tool_call_id: "tc-1",
        tool_name: "query_execute",
        sql_preview: "SELECT 1",
        classification: "read_only",
        status: "pending",
        result_summary: null,
        error: null,
        purpose: null,
      },
    });
  });

  it("keeps what 'Allow for this chat' covers, and the run states A2 to A3b add", () => {
    const call = { tool_call_id: "c1", tool_name: "query_execute", sql_preview: "SELECT 1", classification: "read_only" };
    expect(parseAssistantEvent("tool_call", JSON.stringify({ ...call, status: "pending", chat_sources: ["finance_db"] })))
      .toMatchObject({ payload: { chat_sources: ["finance_db"] } });
    expect(parseAssistantEvent("tool_call", JSON.stringify({ ...call, status: "pending", chat_sources: [1] })))
      .not.toHaveProperty("payload.chat_sources");
    expect(parseAssistantEvent("tool_call", JSON.stringify({ ...call, status: "queued" })))
      .toMatchObject({ payload: { status: "queued" } });
    expect(parseAssistantEvent("tool_retry", JSON.stringify({ failed_tool_call_id: "c1", tool_call_id: "c2", purpose: "Q3 only" })))
      .toMatchObject({ type: "tool_retry", failed_tool_call_id: "c1", tool_call_id: "c2", purpose: "Q3 only" });
    expect(parseAssistantEvent("thread_title", JSON.stringify({ thread_id: "t1", title: "Q3 gap" })))
      .toMatchObject({ type: "thread_title", thread_id: "t1", title: "Q3 gap" });
  });

  it("parses a thinking frame", () => {
    expect(
      parseAssistantEvent(
        "thinking",
        JSON.stringify({
          phase: "skill",
          text: "Loading skill: create-table",
          status: "done",
        }),
      ),
    ).toEqual({
      type: "thinking",
      phase: "skill",
      text: "Loading skill: create-table",
      status: "done",
    });
  });

  it("rejects an unknown thinking phase or status", () => {
    expect(
      parseAssistantEvent(
        "thinking",
        '{"phase":"x","text":"t","status":"done"}',
      ),
    ).toBeNull();
    expect(
      parseAssistantEvent(
        "thinking",
        '{"phase":"act","text":"t","status":"x"}',
      ),
    ).toBeNull();
  });

  it("parses a plan frame and rejects a malformed step", () => {
    expect(
      parseAssistantEvent(
        "plan",
        JSON.stringify({
          steps: [{ id: "a", text: "Understand", status: "running" }],
        }),
      ),
    ).toEqual({
      type: "plan",
      steps: [{ id: "a", text: "Understand", status: "running" }],
    });
    expect(parseAssistantEvent("plan", '{"steps":[{"id":"a"}]}')).toBeNull();
    expect(parseAssistantEvent("plan", '{"steps":"nope"}')).toBeNull();
  });

  it("parses a tool status transition", () => {
    expect(
      parseAssistantEvent(
        "tool_status",
        JSON.stringify({ tool_call_id: "tc-1", status: "running" }),
      ),
    ).toEqual({ type: "tool_status", tool_call_id: "tc-1", status: "running" });
  });

  it("parses factual tool progress with generated SQL", () => {
    expect(
      parseAssistantEvent(
        "tool_progress",
        JSON.stringify({
          tool_call_id: "tc-1",
          stage: "sql_generated",
          text: "Generated SQL",
          sql_preview: "SELECT sku, SUM(revenue) FROM sales GROUP BY sku",
        }),
      ),
    ).toEqual({
      type: "tool_progress",
      tool_call_id: "tc-1",
      stage: "sql_generated",
      text: "Generated SQL",
      sql_preview: "SELECT sku, SUM(revenue) FROM sales GROUP BY sku",
    });
  });

  it("parses ordered content positions and block completion", () => {
    expect(
      parseAssistantEvent(
        "text_delta",
        '{"text":"Before","content_index":0,"content_id":"text-0"}',
      ),
    ).toEqual({
      type: "text_delta",
      text: "Before",
      content_index: 0,
      content_id: "text-0",
    });
    expect(
      parseAssistantEvent(
        "content_block_done",
        '{"content_index":0,"content_id":"text-0"}',
      ),
    ).toEqual({
      type: "content_block_done",
      content_index: 0,
      content_id: "text-0",
    });
  });

  it("parses done, error and ping", () => {
    expect(
      parseAssistantEvent("done", '{"message_id":"m1","finish_reason":"stop"}'),
    ).toEqual({
      type: "done",
      message_id: "m1",
      finish_reason: "stop",
    });
    expect(
      parseAssistantEvent("error", '{"code":"x","message":"boom"}'),
    ).toEqual({
      type: "error",
      code: "x",
      message: "boom",
    });
    expect(parseAssistantEvent("ping", "")).toEqual({ type: "ping" });
  });

  it("carries token usage on done only when the provider reported it", () => {
    expect(
      parseAssistantEvent(
        "done",
        '{"message_id":"m1","finish_reason":"stop","usage":{"total_tokens":412}}',
      ),
    ).toMatchObject({ type: "done", total_tokens: 412 });

    // No usage field: the panel must show nothing, not a zero.
    const withoutUsage = parseAssistantEvent(
      "done",
      '{"message_id":"m1","finish_reason":"stop"}',
    );
    expect(
      withoutUsage?.type === "done" && withoutUsage.total_tokens,
    ).toBeUndefined();
  });

  it("ignores unknown event names and malformed payloads instead of throwing", () => {
    expect(parseAssistantEvent("future_event", '{"a":1}')).toBeNull();
    expect(parseAssistantEvent("text_delta", "not json")).toBeNull();
    expect(parseAssistantEvent("tool_status", '{"status":"nope"}')).toBeNull();
    expect(
      parseAssistantEvent("tool_call", '{"tool_name":"query_execute"}'),
    ).toBeNull();
  });
});

async function framesFrom(chunks: string[]) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const frames = [];
  for await (const frame of readSseFrames(stream)) frames.push(frame);
  return frames;
}

describe("parseAssistantEvent structured blocks (Phase 12)", () => {
  it("parses a table block and coerces columns to strings", () => {
    const event = parseAssistantEvent(
      "table",
      JSON.stringify({
        title: "revenue",
        columns: ["region", "total"],
        rows: [["APAC", "48098.00"]],
      }),
    );
    expect(event).toEqual({
      type: "table",
      payload: {
        title: "revenue",
        columns: ["region", "total"],
        rows: [["APAC", "48098.00"]],
      },
    });
  });

  it("rejects a table block with no rows array", () => {
    expect(
      parseAssistantEvent("table", JSON.stringify({ columns: ["a"] })),
    ).toBeNull();
  });

  it("parses a chart block", () => {
    const event = parseAssistantEvent(
      "chart",
      JSON.stringify({ tool_call_id: "tc-1", chart_spec: '{"mark":"bar"}' }),
    );
    expect(event).toEqual({
      type: "chart",
      payload: {
        tool_call_id: "tc-1",
        chart_spec: '{"mark":"bar"}',
        viz_spec: null,
        presmodel: null,
      },
    });
  });

  it("keeps the viz worksheet and presentation model on a chart block", () => {
    const viz = { marks: { type: "line" } };
    const pm = { mark: "line", row_count: 3 };
    const event = parseAssistantEvent(
      "chart",
      JSON.stringify({
        tool_call_id: "tc-2",
        chart_spec: "{}",
        viz_spec: viz,
        presmodel: pm,
      }),
    );
    expect(event).toMatchObject({
      type: "chart",
      payload: { tool_call_id: "tc-2", viz_spec: viz, presmodel: pm },
    });
  });

  it("keeps the query a chart tool drew from", () => {
    const event = parseAssistantEvent(
      "chart",
      JSON.stringify({ tool_call_id: "chart-1", chart_spec: "{}", source_tool_call_id: "query-1" }),
    );
    expect(event).toMatchObject({
      payload: { tool_call_id: "chart-1", source_tool_call_id: "query-1" },
    });
  });

  it("rejects a chart block missing the spec", () => {
    expect(
      parseAssistantEvent("chart", JSON.stringify({ tool_call_id: "x" })),
    ).toBeNull();
  });

  it("parses a citation block", () => {
    const event = parseAssistantEvent(
      "citation",
      JSON.stringify({ title: "Policy", source: "doc-1", snippet: "text" }),
    );
    expect(event).toEqual({
      type: "citation",
      payload: { title: "Policy", source: "doc-1", snippet: "text" },
    });
  });

  it("ignores unknown event names without throwing", () => {
    expect(
      parseAssistantEvent("future_event", JSON.stringify({ x: 1 })),
    ).toBeNull();
  });
});

describe("readSseFrames", () => {
  it("splits frames and preserves the event name", async () => {
    const frames = await framesFrom([
      'event: text_delta\ndata: {"text":"a"}\n\nevent: done\ndata: {"message_id":"m","finish_reason":"stop"}\n\n',
    ]);
    expect(frames).toEqual([
      { event: "text_delta", data: '{"text":"a"}' },
      { event: "done", data: '{"message_id":"m","finish_reason":"stop"}' },
    ]);
  });

  it("reassembles a frame split across chunks", async () => {
    const frames = await framesFrom([
      "event: text_delta\nda",
      'ta: {"text":"hi"}\n',
      "\n",
    ]);
    expect(frames).toEqual([{ event: "text_delta", data: '{"text":"hi"}' }]);
  });

  it("flushes a trailing frame with no terminating blank line (cancelled stream)", async () => {
    const frames = await framesFrom(["event: ping\ndata: {}"]);
    expect(frames).toEqual([{ event: "ping", data: "{}" }]);
  });
});

describe("parseAssistantEvent native dashboard events", () => {
  it("keeps a committed dashboard change so the page reloads it", () => {
    expect(parseAssistantEvent("dashboard_changed", JSON.stringify({
      tool_call_id: "c1", dashboard_id: "d1", revision: 5, published: true, secret: "x",
    }))).toEqual({ type: "dashboard_changed", tool_call_id: "c1", dashboard_id: "d1", revision: 5, published: true });
    expect(parseAssistantEvent("dashboard_changed", JSON.stringify({ tool_call_id: "c1", dashboard_id: "d1", revision: "5" }))).toBeNull();
  });

  it("keeps Astro's proposed target, bounded, and drops anything unknown", () => {
    const ids = Array.from({ length: 20 }, (_, index) => `w${index}`);
    const parsed = parseAssistantEvent("dashboard_activity", JSON.stringify({
      tool_call_id: "c1", dashboard_id: "d1", action: "move", widget_ids: [...ids, 7], page_id: "p1", sql: "DROP",
    }));
    expect(parsed).toEqual({ type: "dashboard_activity", tool_call_id: "c1", dashboard_id: "d1", action: "move",
      widget_ids: ids.slice(0, 12), page_id: "p1" });
    expect(parseAssistantEvent("dashboard_activity", JSON.stringify({ tool_call_id: "c1", dashboard_id: "d1", action: "drop" }))).toBeNull();
  });
});
