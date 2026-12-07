import { describe, expect, it } from "vitest";
import { parseAssistantEvent } from "@/features/assistant/events";
import { parseStudioRecord } from "./runtime/protocol";
import { emptyRunState, turnReducer } from "./runtime/turn-reducer";
import { turnSegments } from "./studio-transcript";
import { artifactCardMeta } from "./artifacts/artifact-card";
import {
  artifactPlaceholder,
  artifactTurnInput,
  artifactWorkDetail,
  type ArtifactChatLink,
} from "./artifact-chat-link";
import type { ArtifactRegion } from "./artifacts/editor-contract";

/**
 * Astro and the artifact open beside the chat: the `studio_artifact` event
 * becomes a card where it happened (live and on replay), and each message
 * carries the open artifact and the area the person marked.
 */

const record = {
  tool_call_id: "c1",
  artifact_id: "3f1c2a3e-0000-4000-8000-000000000001",
  kind: "sheet",
  title: "Q4 store P&L",
  revision: 4,
  pending_changes: 3,
  action: "proposed",
  run_id: "run-1",
};

describe("studio_artifact event", () => {
  it("keeps the card fields and drops anything else", () => {
    expect(parseAssistantEvent("studio_artifact", JSON.stringify({ ...record, content: { secret: 1 } }))).toEqual({
      type: "studio_artifact",
      ...record,
    });
    expect(parseAssistantEvent("studio_artifact", JSON.stringify({ ...record, kind: "pdf" }))).toBeNull();
    expect(parseAssistantEvent("studio_artifact", JSON.stringify({ ...record, revision: "4" }))).toBeNull();
  });

  it("is a protocol v2 side event that becomes one card, updated by a later revision", () => {
    const first = parseStudioRecord("studio_artifact", { ...record, seq: 3 });
    const later = parseStudioRecord("studio_artifact", { ...record, revision: 5, pending_changes: 0, seq: 9 });
    const stale = parseStudioRecord("studio_artifact", { ...record, revision: 2, seq: 10 });
    expect(first?.type).toBe("aux");
    let state = turnReducer(emptyRunState(), first!);
    state = turnReducer(state, later!);
    state = turnReducer(state, stale!);
    const segments = turnSegments(state.parts);
    expect(segments).toHaveLength(1);
    const [segment] = segments;
    expect(segment.kind).toBe("artifact");
    if (segment.kind !== "artifact") throw new Error("not an artifact card");
    expect(segment.part.artifact.revision).toBe(5);
    expect(artifactCardMeta(segment.part.artifact)).toBe("Sheet · v5");
  });

  it("says how many changes wait for review, and when Astro made the artifact", () => {
    expect(artifactCardMeta({ kind: "doc", revision: 8, pending_changes: 3, action: "proposed" })).toBe("Doc · v8 · 3 to review");
    expect(artifactCardMeta({ kind: "sheet", revision: 1, pending_changes: 0, action: "created" })).toBe("New sheet · v1");
  });
});

describe("the open artifact in the chat", () => {
  const region: ArtifactRegion = {
    anchor: { type: "cells", sheet: "s1", range: "G2:G13" },
    label: "G2:G13",
    detail: "12 stores",
    icon: "table",
    rect: { x: 0, y: 0, width: 10, height: 10 },
  };
  const link = (marked: ArtifactRegion | null): ArtifactChatLink => ({
    artifactId: record.artifact_id,
    title: "Q4 store P&L",
    kind: "sheet",
    mentioned: false,
    region: marked,
    clearRegion: () => undefined,
    reportWork: () => undefined,
  });

  it("sends the artifact and only the marked area's label and anchor", () => {
    expect(artifactTurnInput(null)).toBeNull();
    expect(artifactTurnInput(link(null))).toEqual({ artifact_id: record.artifact_id });
    expect(artifactTurnInput(link(region))).toEqual({
      artifact_id: record.artifact_id,
      region: { label: "G2:G13", anchor: region.anchor },
    });
  });

  it("asks what should change in the marked area", () => {
    expect(artifactPlaceholder(null)).toBeNull();
    expect(artifactPlaceholder(link(null))).toBe("Reply to Astro, or select something in the artifact");
    expect(artifactPlaceholder(link(region))).toBe("What should change in this range?");
  });

  it("names Astro's work on the artifact in plain words", () => {
    expect(artifactWorkDetail("studio_artifact_read", "slides")).toBe("Reading the deck");
    expect(artifactWorkDetail("studio_artifact_propose", "doc")).toBe("Writing changes to the doc");
    expect(artifactWorkDetail("semantic_query", "doc")).toBeNull();
  });
});
