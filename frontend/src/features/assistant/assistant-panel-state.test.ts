import { describe, expect, it } from "vitest";
import {
  ASSISTANT_DEFAULT_WIDTH,
  ASSISTANT_MAX_WIDTH,
  ASSISTANT_MIN_WIDTH,
  assistantCollapsedToPersist,
  clampAssistantWidth,
  parseAssistantWidth,
} from "./assistant-panel-state";

describe("assistant panel persistence polarity", () => {
  it("persists an open panel as not collapsed", () => {
    const persisted = assistantCollapsedToPersist(true);
    expect(persisted).toBe(false);
  });

  it("persists a closed panel as collapsed", () => {
    const persisted = assistantCollapsedToPersist(false);
    expect(persisted).toBe(true);
  });
});

describe("assistant panel width bounds", () => {
  it("clamps below the minimum up to the minimum", () => {
    expect(clampAssistantWidth(ASSISTANT_MIN_WIDTH - 200)).toBe(
      ASSISTANT_MIN_WIDTH,
    );
  });

  it("clamps above the maximum down to the maximum", () => {
    expect(clampAssistantWidth(ASSISTANT_MAX_WIDTH + 200)).toBe(
      ASSISTANT_MAX_WIDTH,
    );
  });

  it("keeps a width inside the range and rounds it", () => {
    expect(clampAssistantWidth(480.6)).toBe(481);
  });

  it("falls back to the default for a non-finite width", () => {
    expect(clampAssistantWidth(Number.NaN)).toBe(ASSISTANT_DEFAULT_WIDTH);
  });

  it("parses a persisted value with the same clamp", () => {
    expect(parseAssistantWidth("500")).toBe(500);
    expect(parseAssistantWidth("9999")).toBe(ASSISTANT_MAX_WIDTH);
    expect(parseAssistantWidth("10")).toBe(ASSISTANT_MIN_WIDTH);
    expect(parseAssistantWidth(undefined)).toBe(ASSISTANT_DEFAULT_WIDTH);
    expect(parseAssistantWidth("not-a-number")).toBe(ASSISTANT_DEFAULT_WIDTH);
  });
});
