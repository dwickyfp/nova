import { describe, expect, it } from "vitest";
import type { AttachedQuery } from "./query-attach";
import {
  restoredMessage,
  transcriptReducer,
  type TranscriptMessage,
} from "./use-assistant-transcript";
import type { AssistantEvent } from "./types";

function reduce(state: TranscriptMessage[], ...events: AssistantEvent[]) {
  return events.reduce(
    (acc, event) => transcriptReducer(acc, { type: "event", event }),
    state,
  );
}

const attachment: AttachedQuery = {
  id: "att-1",
  sql: "SELECT 1",
  tabId: "tab-1",
  fileName: "query.sql",
  database: "db",
  schema: "default",
  role: "ACCOUNTADMIN",
  startLine: 1,
  endLine: 1,
  createdAt: 0,
};

describe("transcriptReducer", () => {
  it("clears prior-role output before displaying new-role results", () => {
    const before = reduce([], { type: "text_delta", text: "finance-secret" });
    const after = reduce(
      before,
      {
        type: "role_changed",
        active_role: "marketing",
        security_context_version: 2,
      },
      { type: "text_delta", text: "marketing result" },
    );
    expect(JSON.stringify(after)).not.toContain("finance-secret");
    expect(after[0].content).toBe("marketing result");
  });
  it("carries attachments and the typed display text on a user message", () => {
    const state = transcriptReducer([], {
      type: "user_message",
      content:
        "[Attached query (file: query.sql)]\n```sql\nSELECT 1\n```\n\n---\n\ndo it",
      attachments: [attachment],
      displayText: "do it",
    });
    expect(state[0].attachments).toEqual([attachment]);
    expect(state[0].display_text).toBe("do it");
  });

  it("leaves a user message without attachments unchanged", () => {
    const state = transcriptReducer([], {
      type: "user_message",
      content: "plain",
    });
    expect(state[0].attachments).toBeUndefined();
    expect(state[0].display_text).toBeUndefined();
  });
  it("appends text deltas into a single streaming assistant message", () => {
    const state = reduce(
      [],
      { type: "text_delta", text: "Hello " },
      { type: "text_delta", text: "world" },
    );
    expect(state).toHaveLength(1);
    expect(state[0].content).toBe("Hello world");
    expect(state[0].turn_state).toBe("streaming");
  });

  it("adds a tool card and updates it by tool_call_id", () => {
    const state = reduce(
      [],
      {
        type: "tool_call",
        payload: {
          tool_call_id: "tc-1",
          tool_name: "query_execute",
          sql_preview: "SELECT 1",
          classification: "read_only",
          status: "pending",
        },
      },
      { type: "tool_status", tool_call_id: "tc-1", status: "running" },
      { type: "tool_status", tool_call_id: "tc-1", status: "done" },
    );
    expect(state).toHaveLength(1);
    expect(state[0].tool_call?.status).toBe("done");
    expect(state[0].tool_call?.sql_preview).toBe("SELECT 1");
  });

  it("marks the failed call when Astro retries it", () => {
    const call = (id: string, status: "pending" | "failed") => ({
      type: "tool_call" as const,
      payload: {
        tool_call_id: id,
        tool_name: "query_execute",
        sql_preview: "SELECT 1",
        classification: "read_only" as const,
        status,
      },
    });
    const state = reduce(
      [],
      call("c1", "failed"),
      call("c2", "pending"),
      { type: "tool_retry", failed_tool_call_id: "c1", tool_call_id: "c2", purpose: "a date filter" },
    );
    expect(state[0].retried).toEqual({ purpose: "a date filter" });
    expect(state[1].retried).toBeUndefined();
  });

  it("names the thread without adding a message", () => {
    const before = reduce([], { type: "text_delta", text: "Hi" });
    expect(reduce(before, { type: "thread_title", thread_id: "t1", title: "Q3 gap" })).toEqual(before);
  });

  it("marks a streaming message done on the done event", () => {
    const state = reduce(
      [],
      { type: "text_delta", text: "answer" },
      { type: "done", message_id: "m-9", finish_reason: "stop" },
    );
    expect(state[0].turn_state).toBe("done");
    expect(state[0].message_id).toBe("m-9");
  });

  it("marks a partial answer cancelled without deleting it", () => {
    const streaming = reduce([], { type: "text_delta", text: "partial" });
    const state = transcriptReducer(streaming, { type: "cancelled" });
    expect(state).toHaveLength(1);
    expect(state[0].content).toBe("partial");
    expect(state[0].turn_state).toBe("cancelled");
  });

  it("keeps an error as a distinct message", () => {
    const state = reduce([], {
      type: "error",
      code: "provider",
      message: "upstream failed",
    });
    expect(state[0].turn_state).toBe("error");
    expect(state[0].content).toBe("upstream failed");
  });

  it("ignores ping frames", () => {
    expect(reduce([], { type: "ping" })).toEqual([]);
  });

  it("collects the plan and thinking steps into one activity block", () => {
    const state = reduce(
      [],
      {
        type: "plan",
        steps: [{ id: "understand", text: "Understand", status: "running" }],
      },
      {
        type: "thinking",
        phase: "plan",
        text: "Understanding",
        status: "running",
      },
      {
        type: "thinking",
        phase: "skill",
        text: "Loading skill: create-table",
        status: "done",
      },
    );
    expect(state).toHaveLength(1);
    expect(state[0].role).toBe("activity");
    expect(state[0].activity_plan?.[0].id).toBe("understand");
    expect(state[0].activity_steps?.map((s) => s.phase)).toEqual([
      "plan",
      "skill",
    ]);
  });

  it("keeps the activity block above the answer and updates it in place", () => {
    const state = reduce(
      [],
      { type: "thinking", phase: "act", text: "Working", status: "running" },
      { type: "text_delta", text: "Answer" },
      { type: "thinking", phase: "answer", text: "Writing", status: "done" },
    );
    expect(state.map((m) => m.role)).toEqual(["activity", "assistant"]);
    expect(state[0].activity_steps).toHaveLength(2);
  });

  it("places each turn's loading activity after its own user message", () => {
    const firstUser = transcriptReducer([], {
      type: "user_message",
      content: "What can Astro do?",
    });
    const firstTurn = reduce(
      firstUser,
      {
        type: "plan",
        steps: [{ id: "first", text: "First plan", status: "pending" }],
      },
      {
        type: "thinking",
        phase: "plan",
        text: "First work",
        status: "running",
      },
      { type: "text_delta", text: "First answer" },
      { type: "done", message_id: "answer-1", finish_reason: "stop" },
    );
    const secondUser = transcriptReducer(firstTurn, {
      type: "user_message",
      content: "Create a task example",
    });
    const secondTurn = reduce(
      secondUser,
      {
        type: "plan",
        steps: [{ id: "second", text: "Second plan", status: "pending" }],
      },
      {
        type: "thinking",
        phase: "plan",
        text: "Second work",
        status: "running",
      },
    );

    expect(secondTurn.map((message) => message.role)).toEqual([
      "user",
      "activity",
      "assistant",
      "user",
      "activity",
    ]);
    expect(secondTurn[1].activity_plan?.[0].text).toBe("First plan");
    expect(secondTurn[1].activity_plan?.[0].status).toBe("done");
    expect(secondTurn[4].activity_plan?.[0].text).toBe("Second plan");
    expect(secondTurn[4].activity_steps?.[0].text).toBe("Second work");
    expect(secondTurn[4].activity_steps?.[0].status).toBe("running");
  });

  it("settles any running activity step when the turn ends", () => {
    const state = reduce(
      [],
      { type: "thinking", phase: "act", text: "Working", status: "running" },
      { type: "text_delta", text: "done" },
      { type: "done", message_id: "m1", finish_reason: "stop" },
    );
    expect(state[0].activity_steps?.every((s) => s.status === "done")).toBe(
      true,
    );
  });

  it.each(["cancelled", "error"] as const)(
    "stops the loading mark when a turn ends with %s",
    (ending) => {
      const running = reduce(
        transcriptReducer([], { type: "user_message", content: "Check this" }),
        {
          type: "plan",
          steps: [{ id: "check", text: "Checking", status: "pending" }],
        },
        { type: "thinking", phase: "plan", text: "Working", status: "running" },
      );
      const state =
        ending === "cancelled"
          ? transcriptReducer(running, { type: "cancelled" })
          : reduce(running, {
              type: "error",
              code: "transport",
              message: "Connection failed",
            });
      expect(state[1].activity_plan?.[0].status).toBe("done");
      expect(state[1].activity_steps?.[0].status).toBe("done");
    },
  );
});

describe("interactive answer blocks", () => {
  const ui = {
    catalog_version: "nova-openui-3", program_sha256: "a".repeat(64), fallback: "Revenue table",
    evidence: {}, state_defaults: {}, actions: [], provenance: { evidence_ids: [], scope: "turn", assumption: false },
  };

  it("streams a block's program and seals it", () => {
    let state = transcriptReducer([], {
      type: "event",
      event: { type: "ui", payload: ui, content_id: "c1", content_index: 1 } as never,
    });
    state = transcriptReducer(state, {
      type: "event", event: { type: "ui_delta", text: "root = ", content_id: "c1" } as never,
    });
    state = transcriptReducer(state, {
      type: "event", event: { type: "ui_delta", text: "Col([])", content_id: "c1" } as never,
    });
    state = transcriptReducer(state, {
      type: "event", event: { type: "content_block_done", content_id: "c1" } as never,
    });
    const block = state[0].blocks?.[0];
    expect(block).toMatchObject({ kind: "ui", id: "c1", complete: true });
    expect(block?.kind === "ui" && block.block.program).toBe("root = Col([])");
  });

  it("brings stored tables, charts, citations and blocks back with the message", () => {
    const restored = restoredMessage({
      message_id: "m1", role: "assistant", content: "Here it is.", created_at: "2026-11-09T00:00:00Z",
      steps: [
        { kind: "reasoning", text: "Planning" },
        { kind: "table", columns: ["city"], rows: [["Jakarta"]], title: "Cities" },
        { kind: "citation", citations: [{ source: "Guide", title: "Stages" }] },
        { kind: "ui", content_id: "c1", ...ui, program: "root = Col([])" },
      ],
    });
    expect(restored.blocks?.map((item) => item.kind)).toEqual(["table", "citation", "ui"]);
    expect(restored.turn_state).toBe("done");
    const user = restoredMessage({
      message_id: "u1", role: "user", content: "Rows?", created_at: "2026-11-09T00:00:00Z",
      attachments: [{ name: "orders.csv" }],
      steps: [{ kind: "table", columns: ["x"], rows: [] }],
    });
    expect(user.blocks).toBeUndefined();
    expect(user.file_names).toEqual(["orders.csv"]);
  });
});
