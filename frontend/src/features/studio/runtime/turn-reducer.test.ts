import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@/features/agents/api";
import {
  applyStudioEvent,
  newTurn,
  replayThread,
  turnSegments,
  type TranscriptTurn,
} from "../studio-transcript";
import contract from "./protocol-v2-contract.json";
import { reduceEvents, turnReducer } from "./turn-reducer";
import { applyToTurn } from "../studio-transcript";
import { encodeV1Turn, parsedEvents, type V1Frame, type V2Record } from "./v2-test-encoder";
import type { StudioEvent } from "./protocol";
import type { ArtifactDraft } from "./artifacts/types";

/**
 * The Studio turn reducer (protocol v2).
 *
 * What a reader depends on: a reopened conversation shows exactly what streamed
 * and in the same order, a resumed stream never duplicates a step, and a role
 * change leaves nothing from the previous role on screen.
 */

type Case = { name: string; run_id: string; role: string; v1: V1Frame[]; v2: V2Record[] };
const cases = contract.cases as unknown as Case[];
const [answerCase, roleCase, interruptedCase] = cases;
const reasoningCase = cases.find((entry) => entry.name.startsWith("live model reasoning"))!;

function live(events: StudioEvent[], id = "t"): TranscriptTurn {
  return events.reduce(
    (turns, event) => applyStudioEvent(turns, id, event),
    [newTurn({ id, question: "Q" })],
  )[0];
}

/**
 * The message the route stores: the frames delivered before the loop's final
 * `done` (the terminal and the seals it adds follow the write), without
 * keep-alives or Mission projections, and only from the last role change on.
 */
function storedMessage(item: Case, outcome = "stop"): AgentMessage {
  const done = item.v1.findIndex((frame) => frame.event === "done");
  const delivered = encodeV1Turn(item.v1.slice(0, done), { runId: item.run_id, role: item.role });
  let journal = delivered.filter((record) => record.event !== "ping" && record.event !== "mission_updated");
  const change = journal.map((record) => record.event).lastIndexOf("role.changed");
  if (change >= 0)
    journal = [...journal.slice(0, change).filter((record) => record.event === "run.started"), ...journal.slice(change)];
  return {
    message_id: String(item.v1[done].data.message_id),
    role: "assistant",
    content: "",
    created_at: "2026-11-23T00:00:00Z",
    steps: [
      { kind: "event_journal", protocol_version: 2, events: journal },
      { kind: "turn_outcome", finish_reason: outcome },
    ],
  } as unknown as AgentMessage;
}

function replayed(message: AgentMessage): TranscriptTurn {
  return replayThread([
    { message_id: "u", role: "user", content: "Q", created_at: "2026-11-23T00:00:00Z" } as AgentMessage,
    message,
  ])[0];
}

/** What a reader sees: ordered parts without per-client fields. */
function view(turn: TranscriptTurn) {
  return {
    parts: turn.run.parts.map(({ seq: _seq, ...part }) => part),
    steps: turn.steps,
    content: turn.content,
    state: turn.state,
    error: turn.error,
    stopReason: turn.stopReason,
  };
}

describe("chart parts", () => {
  it("keep the query a chart tool drew from", () => {
    const state = reduceEvents(parsedEvents(encodeV1Turn([
      { event: "table", data: { tool_call_id: "q-1", title: "Revenue", columns: ["m"], rows: [["Jun"]], content_index: 0, content_id: "run-1:0" } },
      { event: "content_block_done", data: { content_index: 0, content_id: "run-1:0" } },
      { event: "chart", data: { tool_call_id: "chart-1", source_tool_call_id: "q-1", chart_spec: "{}", content_index: 1, content_id: "run-1:1" } },
      { event: "content_block_done", data: { content_index: 1, content_id: "run-1:1" } },
      { event: "done", data: { message_id: "m-1", finish_reason: "stop" } },
    ])));
    const chart = state.parts.find((part) => part.type === "chart");
    expect(chart).toMatchObject({
      state: "done",
      block: { tool_call_id: "chart-1", source_tool_call_id: "q-1" },
    });
  });
});

describe("protocol v2 contract", () => {
  it.each(cases.map((item) => [item.name, item] as const))(
    "the client test encoder matches the server encoder: %s",
    (_name, item) => {
      expect(encodeV1Turn(item.v1, { runId: item.run_id, role: item.role })).toEqual(item.v2);
    },
  );

  it("parses every server event", () => {
    for (const item of cases) expect(parsedEvents(item.v2)).toHaveLength(item.v2.length);
  });
});

describe("turn reducer", () => {
  it("orders parts by the seq of the event that opened them", () => {
    const turn = live(parsedEvents(answerCase.v2));
    const seqs = turn.run.parts.map((part) => part.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(turnSegments(turn.run.parts).map((segment) => segment.kind)).toEqual(["work", "hitl", "work", "content"]);
    expect(turn.content.map((item) => item.id)).toEqual(["content-0", "content-1", "content-2", "content-3", "run-a#12"]);
    expect(turn.content[3]).toMatchObject({ type: "component", block: { component: "KpiTiles" } });
    expect(turn.answer).toBe("Revenue rose 12%.");
    expect(turn.state).toBe("done");
    expect(turn.suggestions).toEqual(["Break it down by region"]);
  });

  it("ignores events at or below the last applied seq, so a resumed stream is idempotent", () => {
    const events = parsedEvents(answerCase.v2);
    const once = reduceEvents(events);
    // A reconnect replays from the start and again from the middle.
    const resumed = reduceEvents([...events.slice(0, 12), ...events, ...events.slice(8)]);
    expect(resumed).toEqual(once);
    expect(turnReducer(once, events[3])).toBe(once);
  });

  it("keeps one plan row when a step resumes after an answer, live and on replay", () => {
    const plan = [{ id: "u", text: "Understand the request", status: "running" }];
    const longer = [...plan, { id: "a", text: "Answer", status: "pending" }];
    const v1: V1Frame[] = [
      { event: "plan", data: { steps: plan } },
      { event: "plan", data: { steps: plan } },
      { event: "plan", data: { steps: longer } },
      { event: "done", data: { message_id: "m", finish_reason: "stop" } },
    ];
    const records = encodeV1Turn(v1);
    const planRows = (turn: TranscriptTurn) =>
      turn.run.parts.filter((part) => part.type === "reasoning" && part.phase === "plan");
    const streamed = live(parsedEvents(records));
    expect(planRows(streamed)).toEqual([
      expect.objectContaining({ planSteps: 2, text: "1. Understand the request\n2. Answer" }),
    ]);
    const reopened = replayed(storedMessage({ name: "plan", run_id: "run-1", role: "ANALYST", v1, v2: records }));
    expect(view(reopened)).toEqual(view(streamed));
    expect(planRows(reopened)).toHaveLength(1);
    // A second plan part (a run that restates its plan) takes the first one's place.
    const restated = parsedEvents(records);
    const start = restated.find((event) => event.type === "part.start")!;
    const again = { ...start, partId: "run-1#9", seq: 99 } as StudioEvent;
    const twice = reduceEvents([...restated.filter((event) => event.type !== "run.finished"), again]);
    expect(twice.parts.filter((part) => part.type === "reasoning" && part.phase === "plan")).toHaveLength(1);
  });

  it("produces the same turn live and from the stored journal", () => {
    for (const [item, outcome] of [
      [answerCase, "stop"],
      [roleCase, "stop"],
      [interruptedCase, "interrupted"],
      [reasoningCase, "stop"],
    ] as const) {
      const streamed = live(parsedEvents(item.v2));
      const reopened = replayed(storedMessage(item, outcome));
      expect(view(reopened), item.name).toEqual(view(streamed));
      expect(reopened.protocolVersion).toBe(2);
      expect(reopened.run.parts.map((part) => part.id)).toEqual(streamed.run.parts.map((part) => part.id));
    }
  });

  it("shows a separator and nothing from the previous role after a role change", () => {
    const earlier = newTurn({ id: "earlier", question: "Before" });
    const turns = parsedEvents(roleCase.v2).reduce(
      (current, event) => applyStudioEvent(current, "t", event),
      [earlier, newTurn({ id: "t", question: "Q" })],
    );
    expect(turns.map((turn) => turn.id)).toEqual(["t"]);
    const [turn] = turns;
    expect(turnSegments(turn.run.parts)[0]).toMatchObject({ kind: "role_change", activeRole: "MARKETING" });
    expect(turn.answer).toBe("Marketing answer.");
    expect(JSON.stringify(turn)).not.toContain("finance-secret");
    expect(turn.run.roleChangedTo).toBe("MARKETING");
  });

  it("closes a waiting call as not run and a running call as not confirmed when the run breaks off", () => {
    const turn = live(parsedEvents(interruptedCase.v2));
    const tools = turn.steps.filter((step) => step.kind === "tool");
    expect(tools.map((step) => [step.id, step.status, step.text])).toEqual([
      ["c1", "failed", "Result not confirmed"],
      ["c2", "cancelled", expect.any(String)],
    ]);
    // The approval it was waiting on can no longer be given.
    expect(turn.run.parts.find((part) => part.type === "hitl_request")).toMatchObject({
      status: "cancelled",
      state: "cancelled",
    });
    expect(turn.error).toBe("Progress could not be saved.");
    expect(turn.state).toBe("error");
    expect(turn.content.find((item) => item.type === "ui")?.complete).toBe(false);
  });

  it("shows a run stopped by storage or a timed-out check under a streamed answer", () => {
    const streamed = parsedEvents(answerCase.v2).filter((event) => event.type !== "run.finished");
    const seq = Math.max(...streamed.map((event) => event.seq)) + 1;
    const after = (code: string) =>
      reduceEvents([...streamed, { type: "run.error", seq, code, message: "Stopped." }]);
    expect(after("run_timed_out")).toMatchObject({ error: "Stopped.", status: "error" });
    expect(after("run_persistence_unavailable")).toMatchObject({ error: "Stopped.", status: "error" });
    // Any other error under a readable answer leaves the answer as it streamed.
    expect(after("tool_failed").error).toBeUndefined();
  });

  it("interleaves model reasoning and narration with tools, and keeps the answer's verified state", () => {
    const turn = live(parsedEvents(reasoningCase.v2));
    const reasoning = turn.run.parts.flatMap((part) => (part.type === "reasoning" ? [[part.source, part.text]] : []));
    expect(reasoning).toEqual([
      ["lakespace", "Choosing the next action"],
      ["model", "The question asks for the top customers, so the orders view answers it."],
      ["narration", "I will read the orders view first."],
      ["lakespace", "Using the semantic view"],
      ["lakespace", "Composing from verified evidence"],
      ["model", "Three customers lead."],
      ["lakespace", "Writing the answer"],
    ]);
    // Reasoning sits between the tool and the answer, not above the whole turn.
    expect(turnSegments(turn.run.parts).map((segment) => segment.kind)).toEqual(["work", "content"]);
    const rows = turn.steps.map((step) => [step.label, step.text]);
    expect(rows).toContainEqual(["model", "Model reasoning"]);
    expect(rows).toContainEqual(["narration", "I will read the orders view first."]);
    expect(turn.steps.find((step) => step.label === "model")?.body).toBe(
      "The question asks for the top customers, so the orders view answers it.",
    );
    expect(turn.content).toMatchObject([{ type: "text", verification: "verified", complete: true }]);
    expect(turn.answer).toBe("Acme leads with 120 orders. Globex follows.");
  });

  it("shows a reasoning part as it grows, whether it came in one piece or many", () => {
    const events = parsedEvents(reasoningCase.v2);
    const modelStart = events.findIndex((event) => event.type === "part.start" && event.part.type === "reasoning" && event.part.source === "model");
    const mid = reduceEvents(events.slice(0, modelStart + 2));
    const part = mid.parts[mid.parts.length - 1];
    expect(part).toMatchObject({ type: "reasoning", source: "model", state: "streaming", text: "The question asks for the top customers, " });
  });

  it("keeps a Mission run's call apart from this run's call with the same id", () => {
    const turn = live(parsedEvents(answerCase.v2));
    const c1 = turn.run.parts.filter((part) => part.type === "tool" && part.toolCallId === "c1");
    expect(c1.map((part) => part.type === "tool" && part.originRunId)).toEqual([undefined, "mission-run"]);
  });
});

describe("chart artifacts", () => {
  const draftCase = cases.find((item) => item.name === "a chart draft with its save suggestion")!;
  const draft = draftCase.v1.find((frame) => frame.event === "artifact_draft")!.data.draft as Record<string, unknown>;
  const ref = String(draft.draft_ref);
  const saved = {
    operation_id: "op-1", dashboard_id: "d1", dashboard_title: "Brand review", workspace_id: "w1",
    chart_id: "c9", widget_id: "wd1", revision: 3, draft_revision: 2,
  };
  /** What the server appends to the journal after the turn: an edit, then a save. */
  function later(journal: V2Record[]): V2Record[] {
    const last = Math.max(...journal.map((record) => Number(record.data.seq ?? 0)));
    const partId = String(journal.find((record) => record.event === "artifact.draft")!.data.part_id);
    const suggestion = String(journal.find((record) => record.event === "save.suggested")!.data.part_id);
    return [
      { event: "artifact.draft", data: { part_id: partId, draft: { ...draft, revision: 2, title: "Units by brand, 2026" }, seq: last + 2, run_id: draftCase.run_id } },
      { event: "artifact.saved", data: { part_id: partId, draft_ref: ref, saved, suggestion_part_id: suggestion, seq: last + 3, run_id: draftCase.run_id } },
    ];
  }

  it("shows the draft in place and one suggestion after it, without rows or a statement", () => {
    const turn = live(parsedEvents(draftCase.v2));
    const types = turn.run.parts.map((part) => part.type);
    expect(types.indexOf("artifact_preview")).toBeLessThan(types.indexOf("save_suggestion"));
    expect(turnSegments(turn.run.parts).filter((segment) => segment.kind === "save")).toHaveLength(1);
    expect(turn.run.parts.find((part) => part.type === "save_suggestion")).toMatchObject({
      capability: "can_save",
      draftRefs: [ref],
      saved: {},
    });
    expect(JSON.stringify(turn.run.parts)).not.toMatch(/"rows"|SELECT/);
  });

  it("keeps one suggestion per turn and never goes back to an older revision", () => {
    const events = parsedEvents(draftCase.v2);
    const turn = live(events);
    const next = Math.max(turn.run.lastSeq, 0) + 1;
    const extra = parsedEvents([
      { event: "save.suggested", data: { part_id: "other", draft_refs: [ref], capability: "role_cannot_author", reason_code: "X", message: "No", seq: next } },
    ]);
    const after = extra.reduce((current, event) => applyToTurn(current, event), turn);
    expect(after.run.parts.filter((part) => part.type === "save_suggestion")).toHaveLength(1);
    expect(after.run.parts.find((part) => part.type === "save_suggestion")).toMatchObject({ capability: "can_save" });

    const partId = String(draftCase.v2.find((record) => record.event === "artifact.draft")!.data.part_id);
    const older = turnReducer(after.run, {
      type: "artifact.draft", seq: next + 1, partId,
      draft: { ...(draft as unknown as ArtifactDraft), revision: 0, title: "Stale" },
    });
    expect(older.parts.find((part) => part.type === "artifact_preview")).toMatchObject({ draft: { revision: 1 } });
  });

  it("marks the draft and the suggestion saved, and a reopened answer shows the same edit and save", () => {
    const stored = storedMessage(draftCase);
    const journalStep = stored.steps![0] as unknown as { events: V2Record[] };
    const appended = later(journalStep.events);

    // Live: the turn finishes, then the edit and the save arrive.
    const streamed = parsedEvents([...draftCase.v2, ...appended]).reduce(
      (turns, event) => applyStudioEvent(turns, "t", event),
      [newTurn({ id: "t", question: "Q" })],
    )[0];
    const preview = streamed.run.parts.find((part) => part.type === "artifact_preview");
    expect(preview).toMatchObject({ draft: { revision: 2, title: "Units by brand, 2026" }, saved: { dashboard_title: "Brand review" } });
    expect(streamed.run.parts.find((part) => part.type === "save_suggestion")).toMatchObject({ saved: { [ref]: saved } });

    // Reopened: the server overlays the same events onto the stored journal.
    journalStep.events = [...journalStep.events, ...appended];
    const reopened = replayed(stored);
    const artifacts = (turn: TranscriptTurn) =>
      turn.run.parts
        .filter((part) => part.type === "artifact_preview" || part.type === "save_suggestion")
        .map(({ seq: _seq, ...part }) => part);
    expect(artifacts(reopened)).toEqual(artifacts(streamed));
    expect(reopened.state).toBe(streamed.state);
  });
});


describe("turn outcome", () => {
  it("keeps the server's outcome beside the finish reason", () => {
    const turn = live(parsedEvents(answerCase.v2));
    expect(turn.run.outcome).toMatchObject({
      schema_version: 1, kind: "answer", reason: "governed_data", finish_reason: "stop",
    });
    expect(turn.run.status).toBe("done");
  });

  it("accepts a run.finished without an outcome (older servers)", () => {
    const turn = live(parsedEvents(roleCase.v2));
    expect(turn.run.outcome).toBeUndefined();
    expect(turn.run.status).toBe("done");
  });

  it("drops an outcome it cannot read and rebuilds a stored one on reopen", () => {
    const malformed = parsedEvents(encodeV1Turn([
      { event: "done", data: { message_id: "m", finish_reason: "stop", outcome: { kind: "answer" } } },
    ]));
    expect(reduceEvents(malformed).outcome).toBeUndefined();
    const stored = storedMessage(answerCase);
    const outcome = (answerCase.v1.find((frame) => frame.event === "done")!.data as { outcome: unknown }).outcome;
    stored.steps = [
      ...(stored.steps ?? []).filter((step) => step.kind !== "turn_outcome"),
      { kind: "turn_outcome", finish_reason: "stop", outcome },
    ];
    expect(replayed(stored).run.outcome).toEqual(outcome);
  });
});
