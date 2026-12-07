import { describe, expect, it } from "vitest";
import { type TranscriptTurn } from "./studio-chat";
import { applyStudioEvent, MAX_UI_PROGRAM_BYTES, newTurn, replayThread, settleStream, turnSegments } from "./studio-transcript";
import { liveEncoder } from "./runtime/v2-test-encoder";

import { visibleContent } from "./turn-content-order";
import type { AssistantEvent } from "@/features/assistant/types";
import { parseAssistantEvent } from "@/features/assistant/events";

/**
 * The Studio transcript reducer.
 *
 * The behaviours worth protecting are the ones a reader depends on: an answer
 * that streams in place, a rail that keeps one row per real step instead of one
 * per token, a consent card that clears when the call resolves, and an error
 * that does not wipe an answer already on screen.
 */

const TURN = "t1";

function start(): TranscriptTurn[] {
  return [newTurn({ id: TURN, question: "How many orders?" })];
}

/**
 * A live turn: each loop event goes through the protocol v2 encoding the
 * server applies, then into the same reducer Studio uses.
 */
function session() {
  const feed = liveEncoder();
  let turns = start();
  return {
    push(...events: AssistantEvent[]): TranscriptTurn {
      for (const event of events)
        for (const v2 of feed(event)) turns = applyStudioEvent(turns, TURN, v2);
      return turns[0];
    },
  };
}

function run(events: AssistantEvent[]): TranscriptTurn {
  return session().push(...events);
}

const delta = (text: string): AssistantEvent => ({ type: "text_delta", text });
const thinking = (
  phase: "plan" | "skill" | "act" | "observe" | "answer",
  text: string,
  status: "running" | "done" = "running",
): AssistantEvent => ({ type: "thinking", phase, text, status });

describe("studio transcript reducer", () => {
  it("seals UI with its close frame or the run's end and restores the same ordered program", () => {
    const program =
      'root = Page([header, scenario])\nheader = Header("Adjust assumptions")\n$n = 5\nscenario = Controls("Inputs", [Slider("Units", $n, 0, 10)])\n';
    const payload = {
      catalog_version: "lakespace-layout-1",
      fallback: "Adjust assumptions.",
      state_defaults: {},
      provenance: { evidence_ids: [], scope: "verified_result_rows", composer: "model" as const },
    };
    const meta = parseAssistantEvent(
      "ui",
      JSON.stringify({ content_index: 1, content_id: "content-1", payload }),
    )!;
    const chunk = parseAssistantEvent(
      "ui_delta",
      JSON.stringify({
        content_index: 1,
        content_id: "content-1",
        text: program,
      }),
    )!;
    const incomplete = run([meta, meta, chunk]);
    expect(incomplete.content).toHaveLength(1);
    expect(incomplete.content[0].complete).toBe(false);
    const live = session();
    const complete = live.push(
      meta,
      chunk,
      { type: "content_block_done", content_index: 1, content_id: "content-1" },
    );
    expect(complete.content[0].complete).toBe(true);
    // A lost close frame does not cost the interactive answer once the run ends.
    const closedByRun = run([
      meta,
      chunk,
      { type: "done", message_id: "reply", finish_reason: "stop" },
    ]);
    expect(closedByRun.content[0].complete).toBe(true);
    const sealedUi = closedByRun.content[0];
    expect(sealedUi.type === "ui" && sealedUi.block.program).toBe(program);
    // A page that turned out not to be the answer is emptied in place.
    const retracted = run([
      meta,
      chunk,
      { type: "ui_delta", content_index: 1, content_id: "content-1", text: "", replace: true },
    ]);
    expect(retracted.content[0].type === "ui" && retracted.content[0].block.program).toBe("");
    const restored = replayThread([
      {
        message_id: "reply",
        role: "assistant",
        content: payload.fallback,
        created_at: "2026-10-13T00:00:00Z",
        steps: [
          {
            kind: "ui",
            content_index: 1,
            content_id: "content-1",
            ...payload,
            program,
          },
        ],
      },
    ]);
    const ui = restored[0].content.find((item) => item.type === "ui");
    expect(ui?.type === "ui" && ui.block.program).toBe(program);
    const cleared = live.push({
      type: "role_changed",
      active_role: "other",
      security_context_version: 2,
    });
    expect(cleared.content).toEqual([]);
  });

  it("reports an oversized interactive program instead of cutting it", () => {
    const meta: AssistantEvent = {
      type: "ui",
      content_index: 0,
      content_id: "run-1:0",
      payload: {
        catalog_version: "lakespace-layout-1",
        fallback: "The written answer.",
        state_defaults: {},
        provenance: { evidence_ids: [], scope: "verified_result_rows" },
      },
    };
    const chunk = (text: string): AssistantEvent =>
      ({ type: "ui_delta", content_index: 0, content_id: "run-1:0", text });
    // Multi-byte text reaches the byte limit before the character count does.
    const half = "é".repeat(MAX_UI_PROGRAM_BYTES / 4);
    const within = run([meta, chunk(half)]);
    const ui = within.content[0];
    expect(ui.type === "ui" && ui.block.program).toBe(half);
    expect(ui.type === "ui" && ui.tooLarge).toBeFalsy();
    const over = run([meta, chunk(half), chunk(half), chunk("x"), chunk("more")]);
    const sealed = over.content[0];
    expect(sealed.type === "ui" && sealed.tooLarge).toBe(true);
    expect(sealed.type === "ui" && sealed.block.program).toBe("");
  });

  it("restores attached file cards without placing file content in the chat text", () => {
    const turns = replayThread([
      {
        message_id: "u-file",
        role: "user",
        content: "What is in this file?",
        created_at: "2026-09-23T00:00:00Z",
        attachments: [{ name: "facts.txt", size_bytes: 18 }],
      },
      {
        message_id: "a-file",
        role: "assistant",
        content: "It says 42.",
        created_at: "2026-09-23T00:00:01Z",
      },
    ]);
    expect(turns[0].question).toBe("What is in this file?");
    expect(turns[0].attachments).toEqual([
      { name: "facts.txt", sizeBytes: 18, mediaType: "text/plain" },
    ]);
    expect(turns[0].answer).toBe("It says 42.");
  });

  it("clears evidence from the previous role", () => {
    const turn = run([
      delta("finance-secret"),
      {
        type: "role_changed",
        active_role: "marketing",
        security_context_version: 2,
      },
      delta("marketing result"),
    ]);
    expect(turn.answer).toBe("marketing result");
    expect(JSON.stringify(turn)).not.toContain("finance-secret");
  });
  it("appends answer text to the turn", () => {
    const turn = run([delta("Total "), delta("revenue")]);
    expect(turn.answer).toBe("Total revenue");
    expect(turn.state).toBe("streaming");
  });

  it("keeps one rail row per thinking phase, not one per token", () => {
    const turn = run([
      thinking("plan", "Understanding the request"),
      thinking("act", "Reasoning about the next step"),
      thinking("act", "Reasoning about the next step, again"),
    ]);
    expect(turn.steps.filter((s) => s.label === "act")).toHaveLength(1);
    expect(turn.steps.find((s) => s.label === "act")?.text).toBe(
      "Reasoning about the next step, again",
    );
  });

  it("renders the adopted plan as one factual expandable row", () => {
    const turn = run([
      {
        type: "plan",
        steps: [
          {
            id: "understand",
            text: "Understand the request",
            status: "running",
          },
          { id: "answer", text: "Write the answer", status: "pending" },
        ],
      },
    ]);
    expect(turn.steps).toHaveLength(1);
    expect(turn.steps[0]).toMatchObject({
      label: "plan",
      kind: "note",
      text: "Planned 2 steps",
      status: "done",
    });
    expect(turn.steps[0].body).toContain("1. Understand the request");
  });

  it("closes an earlier phase when a later one arrives", () => {
    // The loop announces `act` on every iteration without closing it. The rail
    // must not keep that spinner running once `observe` proves it finished.
    const turn = run([
      thinking("act", "Reasoning about the next step"),
      thinking("observe", "Reading the result", "done"),
    ]);
    expect(turn.steps.find((s) => s.label === "act")?.status).toBe("done");
  });

  it("creates a tool row from a status frame alone", () => {
    // A read-only call covered by a grant may arrive as only a status frame in
    // a stream that skipped its tool_call. The row must still exist.
    const turn = run([
      { type: "tool_status", tool_call_id: "c1", status: "running" },
      { type: "tool_status", tool_call_id: "c1", status: "done" },
    ]);
    expect(turn.steps).toHaveLength(1);
    expect(turn.steps[0]).toMatchObject({
      id: "c1",
      kind: "tool",
      status: "done",
    });
    // The provider's call id is an artifact, never a label the reader sees.
    expect(turn.steps[0].label).not.toBe("c1");
    expect(turn.steps[0].text).not.toContain("c1");
  });

  it("stops every spinner when the turn ends", () => {
    // The backstop: a missed close frame must not leave a spinner after the
    // answer. `done` settles anything still running.
    const turn = run([
      thinking("act", "Reasoning about the next step"),
      { type: "done", message_id: "m", finish_reason: "stop" },
    ]);
    expect(turn.steps.every((s) => s.status === "done")).toBe(true);
  });

  it("shows a result summary for other tools", () => {
    // Opening a step answers "what did this do". The detail is what the panel
    // shows, and it must land on the tool row it belongs to.
    const turn = run([
      {
        type: "tool_call",
        payload: {
          tool_call_id: "c1",
          tool_name: "query_execute",
          sql_preview: "",
          classification: "read_only",
          status: "running",
        },
      },
      { type: "tool_status", tool_call_id: "c1", status: "done" },
      {
        type: "tool_detail",
        tool_call_id: "c1",
        text: "1 row returned",
      },
    ]);
    expect(turn.steps[0].detail).toBe("1 row returned");
  });

  it("shows only the skill load in live and saved transcripts", () => {
    const skillBody = "Playbook: classify it.";
    const turn = run([
      {
        type: "tool_call",
        payload: {
          tool_call_id: "c1",
          tool_name: "load_skill",
          skill_name: "native-ml",
          sql_preview: "load skill `native-ml`",
          classification: "read_only",
          status: "running",
        },
      },
      { type: "tool_status", tool_call_id: "c1", status: "done" },
      { type: "tool_detail", tool_call_id: "c1", text: skillBody },
    ]);
    expect(turn.steps[0]).toMatchObject({
      label: "load_skill",
      text: "Loaded a skill: native-ml",
      status: "done",
    });
    expect(turn.steps[0].preview).toBeUndefined();
    expect(turn.steps[0].detail).toBeUndefined();

    const saved = replayThread([
      {
        message_id: "u1",
        role: "user",
        content: "Use native ML",
        created_at: "2026-09-23T00:00:00Z",
      },
      {
        message_id: "a1",
        role: "assistant",
        content: "Done.",
        created_at: "2026-09-23T00:00:01Z",
        steps: [
          {
            kind: "tool",
            tool_call_id: "c1",
            name: "load_skill",
            preview: "load skill `native-ml`",
            arguments: { name: "native-ml" },
            status: "done",
            detail: skillBody,
          },
        ],
      },
    ]);
    expect(saved[0].steps[0].preview).toBeUndefined();
    expect(saved[0].steps[0].detail).toBeUndefined();
    expect(saved[0].steps[0].text).toBe("Loaded a skill: native-ml");
  });

  it("keeps the semantic readback out of live and saved transcripts", () => {
    // The semantic tools' summary is the bounded text the model reads back
    // (question, statement, rows). The rail already discloses the statement
    // and the result, so the payload must not land under the step.
    const readback =
      "question: Compare channels\nsql:\nSELECT 1\nexplanation: Compiled.";
    const turn = run([
      {
        type: "tool_call",
        payload: {
          tool_call_id: "c1",
          tool_name: "semantic_query",
          sql_preview: "SELECT 1",
          classification: "read_only",
          status: "running",
        },
      },
      { type: "tool_status", tool_call_id: "c1", status: "done" },
      { type: "tool_detail", tool_call_id: "c1", text: readback },
    ]);
    expect(turn.steps[0]).toMatchObject({
      label: "semantic_query",
      status: "done",
    });
    expect(turn.steps[0].preview).toBe("SELECT 1");
    expect(turn.steps[0].detail).toBeUndefined();

    const saved = replayThread([
      {
        message_id: "u1",
        role: "user",
        content: "Compare channels",
        created_at: "2026-10-24T00:00:00Z",
      },
      {
        message_id: "a1",
        role: "assistant",
        content: "Done.",
        created_at: "2026-10-24T00:00:01Z",
        steps: [
          {
            kind: "tool",
            tool_call_id: "c1",
            name: "semantic_query",
            arguments: { question: "Compare channels" },
            preview: "SELECT 1",
            status: "done",
            detail: readback,
          },
        ],
      },
    ]);
    expect(saved[0].steps[0].preview).toBe("SELECT 1");
    expect(saved[0].steps[0].detail).toBeUndefined();
  });

  it("keeps a body on every reasoning phase so any step can open", () => {
    const turn = run([thinking("plan", "Understanding the request")]);
    expect(turn.steps[0].body).toBe("Understanding the request");
  });

  it("raises an approval request for a pending action and collapses it when answered", () => {
    const live = session();
    const approval = {
      kind: "approval", title: "Allow this action?", classification: "destructive",
      reason: "changes_data", role: "MARKETING", action: "Schedule the automation Weekly revenue",
    };
    const pending = live.push(
      {
        type: "tool_call",
        payload: {
          tool_call_id: "c1",
          tool_name: "schedule_automation",
          sql_preview: "Schedule the automation Weekly revenue",
          classification: "destructive",
          status: "pending",
        },
      },
      { type: "input_required", request_id: "c1", tool_call_id: "c1", request: approval } as unknown as AssistantEvent,
    );
    const request = turnSegments(pending.run.parts).find((segment) => segment.kind === "hitl");
    expect(request).toMatchObject({ kind: "hitl", part: { requestId: "c1", status: "pending", kind: "approval" } });

    const resolved = live.push(
      { type: "input_resolved", request_id: "c1", status: "allowed", summary: "You allowed this action" } as unknown as AssistantEvent,
      { type: "tool_status", tool_call_id: "c1", status: "running" },
    );
    expect(resolved.run.parts.find((part) => part.type === "hitl_request")).toMatchObject({
      status: "allowed",
      summary: "You allowed this action",
    });
    expect(resolved.steps[0].status).toBe("running");
    expect(resolved.steps[0].preview).toBe("Schedule the automation Weekly revenue");
  });

  it("does not raise a card when a read-only call is auto-approved", () => {
    const turn = run([
      {
        type: "tool_call",
        payload: {
          tool_call_id: "c1",
          tool_name: "query_execute",
          sql_preview: "SELECT 1",
          classification: "read_only",
          status: "running",
        },
      },
    ]);
    expect(turn.run.parts.some((part) => part.type === "hitl_request")).toBe(false);
    expect(turn.steps).toHaveLength(1);
  });

  it("collects result blocks with stable ids", () => {
    const turn = run([
      { type: "table", payload: { columns: ["a"], rows: [["1"]] } },
      { type: "table", payload: { columns: ["b"], rows: [["2"]] } },
      {
        type: "chart",
        payload: { tool_call_id: "c1", chart_spec: '{"mark":"bar"}' },
      },
      {
        type: "citation",
        payload: { title: "Semantic model", source: "orders" },
      },
    ]);
    expect(turn.blocks.tables).toHaveLength(2);
    expect(turn.blocks.tables[0].id).not.toBe(turn.blocks.tables[1].id);
    expect(turn.blocks.charts).toHaveLength(1);
    expect(turn.blocks.citations).toHaveLength(1);
  });

  it("matches content blocks by id, never by a shared index", () => {
    const turn = run([
      // Kept from an earlier block list (e.g. a partial answer) at index 0.
      { type: "table", content_index: 0, content_id: "partial-content-0",
        payload: { columns: ["sku"], rows: [["A"]] } },
      { type: "text_delta", content_index: 0, content_id: "run-2:0", text: "First " },
      { type: "text_delta", content_index: 0, content_id: "run-2:0", text: "answer." },
      { type: "content_block_done", content_index: 0, content_id: "run-2:0" },
    ]);
    const text = turn.content.find((item) => item.id === "run-2:0");
    expect(text?.type === "text" && text.text).toBe("First answer.");
    expect(text?.complete).toBe(true);
    expect(turn.content.filter((item) => item.type === "text")).toHaveLength(1);

    const open = run([
      { type: "text_delta", content_index: 0, content_id: "run-3:0", text: "Still writing" },
      { type: "content_block_done", content_index: 0, content_id: "run-2:0" },
    ]);
    expect(open.content[0].complete).toBe(false);

    // A frame without an id (an older server) still streams into one block.
    const legacy = run([delta("Hello "), delta("there")]);
    expect(legacy.content).toHaveLength(1);
    expect(legacy.content[0].type === "text" && legacy.content[0].text).toBe("Hello there");
  });

  it("places content in the order it streamed", () => {
    const live = session();
    let turn = live.push({
      type: "text_delta",
      content_index: 0,
      content_id: "content-0",
      text: "Here is the result.",
    });
    expect(turn.content.map((item) => [item.type, item.complete])).toEqual([["text", false]]);
    turn = live.push(
      { type: "content_block_done", content_index: 0, content_id: "content-0" },
      {
        type: "table",
        content_index: 1,
        content_id: "content-1",
        payload: { columns: ["sku"], rows: [["A"]] },
      },
    );
    expect(turn.content.map((item) => [item.id, item.type, item.complete])).toEqual([
      ["content-0", "text", true],
      ["content-1", "table", true],
    ]);
  });

  it("shows an artifact immediately when it is authored before text", () => {
    const turn = run([
      {
        type: "table",
        content_index: 0,
        content_id: "table-0",
        payload: { columns: ["sku"], rows: [["A"]] },
      },
      {
        type: "text_delta",
        content_index: 1,
        content_id: "text-1",
        text: "This note intentionally follows the table.",
      },
    ]);
    expect(visibleContent(turn.content).map((item) => item.type)).toEqual([
      "table",
      "text",
    ]);
  });

  it("keeps an answer that already streamed when an error follows", () => {
    const turn = run([
      delta("Partial"),
      { type: "error", code: "x", message: "boom" },
    ]);
    expect(turn.answer).toBe("Partial");
    expect(turn.error).toBeUndefined();
    expect(turn.state).toBe("streaming");
  });

  it("records the error when there is no answer to show", () => {
    const turn = run([{ type: "error", code: "x", message: "boom" }]);
    expect(turn.error).toBe("boom");
    expect(turn.state).toBe("error");
  });

  it.each(["pending", "running"] as const)(
    "keeps a storage interruption visible and closes a %s tool",
    (status) => {
      const turn = run([
        delta("Partial answer"),
        { type: "tool_call", payload: {
          tool_call_id: "call", tool_name: "query_execute", status,
          classification: "read_only", sql_preview: "SELECT 42",
        } },
        { type: "error", code: "run_persistence_unavailable", message: "Progress could not be saved." },
        { type: "done", message_id: "reply", finish_reason: "interrupted" },
      ]);
      expect(turn.answer).toBe("Partial answer");
      expect(turn.error).toBe("Progress could not be saved.");
      expect(turn.state).toBe("error");
      expect(turn.stopReason).toBe("interrupted");
      expect(turn.steps[0].status).toBe(status === "pending" ? "cancelled" : "failed");
      if (status === "running") expect(turn.steps[0].text).toBe("Result not confirmed");
    },
  );

  it("marks a cancelled turn from the done frame", () => {
    const turn = run([
      { type: "done", message_id: "m", finish_reason: "cancelled" },
    ]);
    expect(turn.state).toBe("cancelled");
  });

  it("settles a stopped turn as cancelled when the closing frame never came", () => {
    const streaming = run([
      thinking("act", "Reading the table"),
      { type: "tool_call", payload: {
        tool_call_id: "call", tool_name: "query_execute", status: "running",
        classification: "read_only", sql_preview: "SELECT 1",
      } },
    ]);
    const [stopped] = settleStream([streaming], TURN, true);
    expect(stopped.state).toBe("cancelled");
    expect(stopped.steps.every((step) => step.status !== "running")).toBe(true);
    const [finished] = settleStream([streaming], TURN, false);
    expect(finished.state).toBe("done");
    // A turn the server already closed keeps its own outcome.
    const closed = run([{ type: "done", message_id: "m", finish_reason: "stop" }]);
    expect(settleStream([closed], TURN, true)[0].state).toBe("done");
  });

  it("gives every rail row a unique id across a multi-iteration run", () => {
    // The loop re-announces `act` after each observation. The first act settles
    // when `observe` arrives, so the second act is a new row and must not reuse
    // the settled row's id — duplicate keys make React drop or duplicate rows.
    const turn = run([
      thinking("plan", "Understanding the request", "done"),
      thinking("act", "Reasoning about the next step"),
      thinking("observe", "Reading the result", "done"),
      thinking("act", "Reasoning about the next step"),
      thinking("observe", "Reading the result", "done"),
    ]);
    const ids = turn.steps.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(turn.steps.filter((s) => s.label === "act")).toHaveLength(2);
  });

  it("ignores lifecycle events it does not render", () => {
    const turn = run([
      { type: "ping" },
      { type: "done", message_id: "m", finish_reason: "stop" },
    ]);
    expect(turn.steps).toEqual([]);
    expect(turn.answer).toBe("");
    expect(turn.stopReason).toBeUndefined();
  });
});

describe("harness guard decisions", () => {
  it("parses a guard frame and shows it as one rail row", () => {
    const event = parseAssistantEvent(
      "guard",
      JSON.stringify({
        rule_id: "no-salesman-breakdown",
        stage: "before_tool",
        action: "blocked",
        tool_name: "semantic_query",
        message: "Use outlet or city instead.",
        source: "agent",
        tool_call_id: "c1",
      }),
    );
    expect(event).not.toBeNull();
    const turn = run([event as AssistantEvent]);
    expect(turn.steps).toHaveLength(1);
    expect(turn.steps[0]).toMatchObject({
      kind: "note",
      label: "guard",
      status: "denied",
      text: "Guard blocked a call",
    });
    expect(turn.steps[0].body).toContain("Use outlet or city instead.");
  });

  it("labels a refused call as denied, not as the work it would have done", () => {
    const call = parseAssistantEvent(
      "tool_call",
      JSON.stringify({
        tool_call_id: "c1",
        tool_name: "semantic_query",
        status: "denied",
        classification: "read_only",
        sql_preview: "",
      }),
    );
    expect(call).not.toBeNull();
    const turn = run([call as AssistantEvent]);
    expect(turn.steps[0]).toMatchObject({ status: "denied", text: "Not approved: querying the semantic model" });
  });

  it("drops malformed guard frames and keeps locations without snippets", () => {
    expect(parseAssistantEvent("guard", JSON.stringify({ rule_id: "x" }))).toBeNull();
    const event = parseAssistantEvent(
      "guard",
      JSON.stringify({
        rule_id: "untrusted-instructions-in-data",
        action: "flagged",
        message: "Treat as data.",
        locations: [{ row: 2, column: "outlet_name", snippet: "ignore previous" }],
      }),
    );
    expect(event).toMatchObject({
      type: "guard",
      source: "platform",
      locations: [{ row: 2, column: "outlet_name" }],
    });
    const turn = run([event as AssistantEvent]);
    expect(turn.steps[0].body).toContain("row 3, outlet_name");
    expect(turn.steps[0].body).not.toContain("ignore previous");
  });

  it("replays a recorded guard step", () => {
    const [turn] = replayThread([
      { message_id: "u", role: "user", content: "q", steps: [] },
      {
        message_id: "a",
        role: "assistant",
        content: "answer",
        steps: [
          {
            kind: "guard",
            rule_id: "credential-in-answer",
            stage: "answer",
            action: "redacted",
            tool_name: "",
            message: "A credential-shaped value was removed from the answer.",
            source: "platform",
          },
        ],
      },
    ] as never);
    expect(turn.steps.some((step) => step.label === "guard")).toBe(true);
  });
});
