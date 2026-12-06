import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FINDING_TONE,
  OVERALL_LABEL,
  OVERALL_TONE,
  fetchAlerts,
  fetchReadiness,
  firingAlerts,
  sortAlerts,
  type Alert,
} from "./api";

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => ({}),
  });
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

function alert(overrides: Partial<Alert>): Alert {
  return {
    id: "x",
    title: "title",
    category: "membership",
    severity: "warning",
    status: "ok",
    value: null,
    threshold: "t",
    description: "d",
    detail: "det",
    ...overrides,
  };
}

describe("monitoring health API", () => {
  it("fetches alerts from the monitoring endpoint", async () => {
    await fetchAlerts();
    expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/monitoring/alerts");
    expect(fetchMock.mock.calls[0][1]?.method ?? "GET").toBe("GET");
  });

  it("fetches the readiness audit", async () => {
    await fetchReadiness();
    expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/monitoring/readiness");
  });
});

describe("sortAlerts", () => {
  it("puts firing rules first and keeps the API order for the rest", () => {
    const sorted = sortAlerts([
      alert({ id: "ok", status: "ok" }),
      alert({ id: "unknown", status: "unknown" }),
      alert({ id: "firing", status: "firing" }),
      alert({ id: "ok2", status: "ok" }),
    ]);
    expect(sorted.map((a) => a.id)).toEqual(["firing", "ok", "unknown", "ok2"]);
  });

  it("orders critical before warning within firing", () => {
    const sorted = sortAlerts([
      alert({ id: "warn", status: "firing", severity: "warning" }),
      alert({ id: "crit", status: "firing", severity: "critical" }),
    ]);
    expect(sorted.map((a) => a.id)).toEqual(["crit", "warn"]);
  });

  it("does not mutate the input", () => {
    const input = [
      alert({ id: "ok", status: "ok" }),
      alert({ id: "f", status: "firing" }),
    ];
    sortAlerts(input);
    expect(input[0].id).toBe("ok");
  });
});

describe("firingAlerts", () => {
  it("keeps only firing alerts", () => {
    const result = firingAlerts([
      alert({ id: "f", status: "firing" }),
      alert({ id: "u", status: "unknown" }),
      alert({ id: "o", status: "ok" }),
    ]);
    expect(result.map((a) => a.id)).toEqual(["f"]);
  });
});

describe("overall tone and label maps", () => {
  it("maps every overall state to a tone", () => {
    for (const state of [
      "healthy",
      "warning",
      "critical",
      "degraded",
      "unavailable",
    ] as const) {
      expect(OVERALL_TONE[state]).toBeTruthy();
      expect(OVERALL_LABEL[state]).toBeTruthy();
    }
  });
});

describe("finding tones", () => {
  it("every finding status has a tone", () => {
    expect(FINDING_TONE.BLOCKED).toBe("danger");
    expect(FINDING_TONE.PASS).toBe("success");
    expect(FINDING_TONE.NEEDS_CHANGE).toBe("warning");
    expect(FINDING_TONE.REVIEW).toBe("neutral");
  });
});
