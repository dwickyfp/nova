import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { cleanup, render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "@/lib/api-client";
import { useAuthStore } from "@/stores/auth-store";
import {
  newspaperApi,
  type Newspaper,
  type Story,
  type StoryDetail,
} from "./newspaper-api";
import { NewspaperPage } from "./newspaper-page";
import { NewsTopControls } from "./news-top-controls";
import { intelligenceApi } from "@/features/intelligence/lifecycle-api";
import "@/styles/index.css";

const series = Array.from({ length: 29 }, (_, index) => ({
  date: new Date(Date.UTC(2026, 8, 6 + index)).toISOString().slice(0, 10),
  value: index === 28 ? 254505601 : 380000000 + (index % 7) * 6000000,
  count: 900,
}));

function story(overrides: Partial<Story> = {}): Story {
  return {
    id: "story-bandung",
    revision: 1,
    view_id: "retail",
    semantic_version: 3,
    metric: "revenue",
    metric_label: "Revenue",
    unit: "IDR",
    slice: { dimension: "city", value: "Bandung" },
    edition_date: "2026-10-04",
    baseline_dates: ["2026-09-27", "2026-09-20", "2026-09-13", "2026-09-06"],
    before: 389127213,
    after: 254505601,
    change: -134621612,
    relative_change: -0.346,
    severity: "critical",
    rank: 1,
    confidence: "medium",
    series,
    drivers: [],
    narrative: {
      headline: "Revenue fell 34.6% in Bandung",
      deck: "IDR 254,505,601 on Sunday, 4 October 2026, against a typical Sunday of IDR 389,127,213.",
      what_happened: "Revenue for city Bandung came to IDR 254,505,601 on Sunday.",
      why_it_matters: "The change is larger than the materiality threshold set for this view.",
      what_to_check: "The cause has not been established. Confirm the data is complete.",
    },
    business_rules: [
      {
        source: "metric",
        name: "Revenue",
        text: "A daily move of more than ten percent must be explained in the weekly review.",
      },
    ],
    narrative_source: "model",
    impact: "unfavorable",
    highlights: [
      { text: "IDR 134,621,612", kind: "change" },
      { text: "IDR 254,505,601", kind: "figure" },
      { text: "Revenue", kind: "subject" },
      { text: "Bandung", kind: "subject" },
    ],
    reaction: null,
    score: 2.3,
    head: true,
    reason: "Largest move in this edition",
    ...overrides,
  };
}

const online = story({
  id: "story-online",
  slice: { dimension: "channel", value: "Online" },
  severity: "warning",
  rank: 2,
  relative_change: 0.143,
  change: 40000000,
  impact: "favorable",
  score: 1.1,
  head: false,
  narrative: { ...story().narrative, headline: "Revenue rose 14.3% in Online" },
});
const paper: Newspaper = {
  edition_date: "2026-10-04",
  sections: [
    {
      view_id: "retail",
      name: "news_retail_sales",
      edition_date: "2026-10-04",
      pressed_at: "2026-10-05T02:00:00Z",
      stories: [online, story()],
    },
  ],
};

function mount(props: Partial<Parameters<typeof NewspaperPage>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <div className="flex h-dvh min-w-0 flex-col">
        <NewspaperPage onOpen={vi.fn()} onInvestigate={vi.fn()} {...props} />
      </div>
    </QueryClientProvider>,
  );
}

afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
  useAuthStore.getState().auth.setUser(null);
  document.documentElement.classList.remove("dark");
});

it.each([
  { width: 320, dark: true },
  { width: 1280, dark: false },
])("lays out the front page at $width px without page overflow", async ({ width, dark }) => {
  await page.viewport(width, 800);
  document.documentElement.classList.toggle("dark", dark);
  vi.spyOn(newspaperApi, "read").mockResolvedValue(paper);
  const onOpen = vi.fn();
  const screen = await mount({ onOpen });

  const phone = width < 640;
  // A phone (M7) titles the page in its app bar and names the paper in the masthead.
  await expect.element(screen.getByRole("heading", { level: phone ? 2 : 1, name: "News", exact: true })).toBeVisible();
  if (phone) await expect.element(screen.getByRole("heading", { level: 1 })).toBeVisible();
  // The critical story leads even though the edition lists it second.
  const lead = screen.getByRole("article", { name: "Lead story" });
  await expect
    .element(lead.getByRole("heading", { level: 2, name: "Revenue fell 34.6% in Bandung" }))
    .toBeVisible();
  if (!phone) {
    await expect.element(lead.getByText("What happened", { exact: true })).toBeVisible();
    await expect.element(lead.getByText("What to check", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("group", { name: "Days shown" }).first()).toBeInTheDocument();
  } else {
    // The phone's chart reads a day on a tap.
    await expect.element(lead.getByRole("img", { name: /last \d+ days/ })).toBeVisible();
  }
  // The other story moves to "In brief", beside the lead on a wide screen.
  const brief = document.querySelector('[data-slot="in-brief"]')!;
  expect(brief.textContent).toContain("Revenue rose 14.3% in Online");
  if (width >= 1024) {
    expect(brief.getBoundingClientRect().left).toBeGreaterThan(lead.element().getBoundingClientRect().right);
  } else {
    expect(brief.getBoundingClientRect().top).toBeGreaterThan(lead.element().getBoundingClientRect().bottom - 1);
  }
  await lead.getByRole("button", { name: "Revenue fell 34.6% in Bandung", exact: true }).click();
  expect(onOpen).toHaveBeenCalledWith("story-bandung");
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  for (const element of document.querySelectorAll("article, figure, section"))
    expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(width + 0.5);
  await page.screenshot();
});

it("lays out the tablet front page as KPI cards, the lead story and In brief beside it (M9)", async () => {
  await page.viewport(820, 1152);
  vi.spyOn(newspaperApi, "read").mockResolvedValue(paper);
  const screen = await mount();

  const lead = screen.getByRole("article", { name: "Lead story" });
  await expect.element(lead.getByRole("heading", { level: 2, name: "Revenue fell 34.6% in Bandung" })).toBeVisible();
  const headline = getComputedStyle(lead.getByRole("heading", { level: 2 }).element());
  expect([headline.fontSize, headline.lineHeight]).toEqual(["28px", "34px"]);
  const brief = document.querySelector('[data-slot="in-brief"]')!.getBoundingClientRect();
  expect(brief.left).toBeGreaterThan(lead.element().getBoundingClientRect().right);
  expect(getComputedStyle(document.querySelector('[data-slot="in-brief"]')!).borderInlineStartWidth).toBe("1px");
  for (const card of document.querySelectorAll('[data-slot="conditions"] > div'))
    expect(card.getBoundingClientRect().height).toBe(84);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(820);
  await page.viewport(1280, 800);
});

it("explains an edition with nothing the reader can see", async () => {
  vi.spyOn(newspaperApi, "read").mockResolvedValue({
    ...paper,
    sections: [{ ...paper.sections[0], stories: [] }],
  });
  const screen = await mount();

  await expect.element(screen.getByText("Nothing material in this edition")).toBeVisible();
});

it("explains when no edition exists yet", async () => {
  vi.spyOn(newspaperApi, "read").mockResolvedValue({ edition_date: null, sections: [] });
  const screen = await mount();

  await expect.element(screen.getByText("No edition to read yet")).toBeVisible();
});

it("names the missing day when a past edition was not pressed", async () => {
  vi.spyOn(newspaperApi, "read").mockResolvedValue({ edition_date: null, sections: [] });
  const screen = await mount({ edition: "2026-09-30" });

  await expect.element(screen.getByText("No edition for this day")).toBeVisible();
  expect(vi.mocked(newspaperApi.read).mock.calls[0][0]).toBe("2026-09-30");
});

it("tells a user without the entitlement who can enable News", async () => {
  vi.spyOn(newspaperApi, "read").mockRejectedValue(new ApiError(403, "Denied"));
  const screen = await mount();

  await expect
    .element(screen.getByText("News is not enabled for your account"))
    .toBeVisible();
  expect(screen.getByRole("button", { name: "Retry" }).query()).toBeNull();
});

it("offers a retry when the edition fails to load", async () => {
  const read = vi.spyOn(newspaperApi, "read").mockRejectedValue(new ApiError(500, "Down"));
  const screen = await mount();
  await expect.element(screen.getByText("The edition could not be loaded")).toBeVisible();

  read.mockResolvedValue(paper);
  await screen.getByRole("button", { name: "Retry" }).click();

  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Revenue fell 34.6% in Bandung" }))
    .toBeVisible();
});

it("drops the cached edition when the signed-in principal changes", async () => {
  useAuthStore.getState().auth.setUser({ username: "bandung", roles: ["news_reader"] });
  const read = vi.spyOn(newspaperApi, "read").mockResolvedValue(paper);
  const screen = await mount();
  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Revenue fell 34.6% in Bandung" }))
    .toBeVisible();

  read.mockResolvedValue({ ...paper, sections: [{ ...paper.sections[0], stories: [] }] });
  useAuthStore.getState().auth.setUser({ username: "jakarta", roles: ["news_reader"] });

  await expect.element(screen.getByText("Nothing material in this edition")).toBeVisible();
  expect(screen.getByText("Revenue fell 34.6% in Bandung").query()).toBeNull();
});

it("narrows the front page to one desk and back", async () => {
  const ops = story({
    id: "story-ops",
    view_id: "ops",
    severity: "warning",
    rank: 3,
    metric_label: "Same-day delivery",
    narrative: { ...story().narrative, headline: "Same-day delivery back above 90%" },
  });
  vi.spyOn(newspaperApi, "read").mockResolvedValue({
    ...paper,
    sections: [
      ...paper.sections,
      { view_id: "ops", name: "news_operations", edition_date: "2026-10-04", pressed_at: "2026-10-05T02:00:00Z", stories: [ops] },
    ],
  });
  const screen = await mount();
  const desks = screen.getByRole("group", { name: "Desks" }).first();
  await expect.element(desks.getByRole("button", { name: /All desks\s*3/ })).toHaveAttribute("aria-pressed", "true");
  const tally = () => document.querySelector('[data-slot="desk-bar"]')?.textContent ?? "";
  await expect.poll(tally).toContain("1 critical");

  await desks.getByRole("button", { name: /operations/i }).click();
  await expect
    .element(screen.getByRole("article", { name: "Lead story" }).getByRole("heading", { level: 2 }))
    .toHaveTextContent("Same-day delivery back above 90%");
  await expect.poll(tally).toContain("0 critical");
  await desks.getByRole("button", { name: /All desks/ }).click();
  await expect
    .element(screen.getByRole("article", { name: "Lead story" }).getByRole("heading", { level: 2 }))
    .toHaveTextContent("Revenue fell 34.6% in Bandung");
});

// SPEC News "Top bar actions": Monitor alerts and the edition picker sit in
// LakeStudio's top bar (N1, N5, N6a), not inside the paper, so the page itself
// takes no alerts handler.
it("opens the monitor alerts desk from the top bar with its open count", async () => {
  await page.viewport(1280, 800);
  vi.spyOn(newspaperApi, "read").mockResolvedValue(paper);
  vi.spyOn(intelligenceApi, "page").mockResolvedValue({
    items: [
      { id: "n1", status: "open" },
      { id: "n2", status: "acknowledged" },
      { id: "n3", status: "resolved" },
    ],
  } as unknown as Awaited<ReturnType<typeof intelligenceApi.page>>);
  const onAlerts = vi.fn();
  const onEdition = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const screen = await render(
    <QueryClientProvider client={client}>
      <NewsTopControls onEdition={onEdition} onAlerts={onAlerts} alerts={false} />
    </QueryClientProvider>,
  );
  const button = screen.getByRole("button", { name: /^Monitor alerts/ });
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  await expect.element(button).toHaveTextContent("2");
  await button.click();
  expect(onAlerts).toHaveBeenCalledOnce();

  await expect.element(screen.getByRole("button", { name: /^Choose an edition\. Showing Today/ })).toBeVisible();
  await screen.getByRole("button", { name: "Previous edition" }).click();
  expect(onEdition).toHaveBeenCalledWith("2026-10-03");
  await expect.element(screen.getByRole("button", { name: "Next edition" })).toBeDisabled();
});

const detail: StoryDetail = {
  ...story({
    slice: null,
    drivers: [
      { dimension: "city", value: "Jakarta", before: 900, after: 1040, change: 140 },
      { dimension: "city", value: "Bandung", before: 400, after: 460, change: 60 },
    ],
  }),
  view_name: "news_retail_sales",
  pressed_at: "2026-10-05T02:00:00Z",
};

it.each([
  { width: 390, dark: false },
  { width: 1280, dark: true },
])("reads a story on its own page at $width px", async ({ width, dark }) => {
  await page.viewport(width, 900);
  document.documentElement.classList.toggle("dark", dark);
  vi.spyOn(newspaperApi, "read").mockResolvedValue(paper);
  vi.spyOn(newspaperApi, "story").mockResolvedValue(detail);
  vi.spyOn(newspaperApi, "incident").mockResolvedValue({ incident: null });
  const onOpen = vi.fn();
  const screen = await mount({ story: "story-bandung", onOpen, investigateAgentId: "revenue" });

  await expect
    .element(screen.getByRole("heading", { level: 1, name: "Revenue fell 34.6% in Bandung" }))
    .toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "What happened" })).toBeInTheDocument();
  await expect.element(screen.getByRole("heading", { name: "Business rules" })).toBeInTheDocument();
  if (width < 640) {
    // M8: the desk in a pushed app bar, and "Ask about this story" where the tabs were.
    await expect.element(screen.getByRole("button", { name: "Back to the front page" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { level: 1, name: "News retail sales desk" })).toBeVisible();
  }
  await expect
    .element(screen.getByText("A daily move of more than ten percent must be explained in the weekly review."))
    .toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /Investigate in Studio/ })).toBeEnabled();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  await page.screenshot();
});

it("asks for an agent before a story can be investigated", async () => {
  vi.spyOn(newspaperApi, "read").mockResolvedValue(paper);
  vi.spyOn(newspaperApi, "story").mockResolvedValue(detail);
  vi.spyOn(newspaperApi, "incident").mockResolvedValue({ incident: null });
  const investigate = vi.spyOn(newspaperApi, "investigate");
  const screen = await mount({ story: "story-bandung", investigateAgentId: null });

  const button = screen.getByRole("button", { name: /Investigate in Studio/ });
  await expect.element(button).toBeDisabled();
  await expect.element(button).toHaveAttribute("title", "Add an agent in Studio to investigate stories");
  expect(investigate).not.toHaveBeenCalled();
});

// N4b: a newer pressing waits behind a notice that names the move once, with
// both percentages at one precision and each unit written once.
it("announces a newer pressing with matching precision and one unit", async () => {
  const condition = (metric: string, label: string, unit: string, value: number) => ({
    metric, metric_label: label, unit, value, before: value, change: 0, relative_change: 0, impact: null, series: [],
  });
  const at = (pressed: string, refund: number, stockouts: number): Newspaper => ({
    ...paper,
    sections: [{
      ...paper.sections[0],
      pressed_at: pressed,
      conditions: [condition("refund_rate", "Refund rate", "%", refund), condition("stockouts", "Stock-outs", "SKUs", stockouts)],
    }],
  });
  const read = vi.spyOn(newspaperApi, "read").mockResolvedValue(at("2026-10-05T02:00:00Z", 6, 130));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const screen = await render(
    <QueryClientProvider client={client}>
      <div className="flex h-dvh min-w-0 flex-col">
        <NewspaperPage onOpen={vi.fn()} onInvestigate={vi.fn()} />
      </div>
    </QueryClientProvider>,
  );
  await expect.element(screen.getByRole("heading", { level: 2, name: "Revenue fell 34.6% in Bandung" })).toBeVisible();

  read.mockResolvedValue(at("2026-10-05T02:58:00Z", 6.1, 112));
  await client.invalidateQueries();
  const notice = screen.getByRole("status").filter({ hasText: "Show what changed" });
  await expect.element(notice).toHaveTextContent(/Refund rate is now 6\.1%, up from 6\.0% at/);
  expect(notice.element().textContent).not.toContain("SKUs SKUs");
  await notice.getByRole("button", { name: "Show what changed" }).click();
  // The moved figure is marked, in the strip and in the tablet cards alike.
  await expect
    .poll(() => [...document.querySelectorAll('[data-slot="conditions"] [data-updated]')].map((node) => node.textContent))
    .toContain("112 SKUs");
});
