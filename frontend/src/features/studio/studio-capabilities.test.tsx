import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StudioCapabilities } from "./studio-capabilities";
import { SkillEditor } from "./skill-editor";
import { api } from "@/lib/api-client";
import { capabilitiesApi } from "./capabilities-api";
import { extractSkillDraft } from "./skill-document";
import { MAX_SKILL_BYTES } from "./skill-document";
import "@/styles/index.css";

const mocks = vi.hoisted(() => ({
  personal: vi.fn(),
  upload: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  list: vi.fn(),
  createThread: vi.fn(),
  stream: vi.fn(),
}));
vi.mock("@/features/agents/api", () => ({
  agentsApi: mocks,
  skillsApi: mocks,
  studioApi: mocks,
  streamAgentTurn: mocks.stream,
}));

const documentText =
  "---\nname: weekly-review\ndescription: Review weekly reports\n---\nAsk for a report. Summarize changes.";
const skill = {
  skill_id: "s1",
  name: "weekly-review",
  description: "Review weekly reports",
  body: documentText,
  source: "user",
};

const mineRow = {
  skill_id: "s1",
  name: "weekly-review",
  description: "Review weekly reports",
  source: "mine" as const,
  shared_with: null,
  read_only: false,
  enabled: true,
  used_30d: 12,
};
const builtinRow = {
  ...mineRow,
  skill_id: null,
  name: "make-a-chart",
  description: "Draw a chart from a result",
  source: "builtin" as const,
  read_only: true,
  used_30d: 0,
};
const passed = {
  name: "weekly-review",
  description: "Review weekly reports",
  checks: [
    { id: "name", status: "ok", title: "Name and description", detail: "Clear enough for Astro to pick it" },
    { id: "secrets", status: "ok", title: "Secrets", detail: "No keys, passwords or tokens found" },
  ],
};

function wrap(children: React.ReactNode) {
  return (
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <div className="flex h-dvh flex-col">{children}</div>
    </QueryClientProvider>
  );
}

describe("Studio personal capabilities", () => {
  let skills: MockInstance<typeof capabilitiesApi.skills>;
  let verify: ReturnType<typeof vi.fn<(document: string) => Promise<unknown>>>;
  beforeEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
    skills = vi
      .spyOn(capabilitiesApi, "skills")
      .mockResolvedValue({ skills: [], count: 0, usage_days: 30 });
    vi.spyOn(capabilitiesApi, "connectors").mockResolvedValue({
      connectors: [
        {
          server_id: "c1",
          name: "Company docs",
          description: "Internal documentation",
          status: "listed",
          enabled: true,
          tools: [],
        },
      ],
      count: 1,
      can_manage: false,
    });
    vi.spyOn(capabilitiesApi, "memorySummary").mockResolvedValue({ count: 0, enabled: true });
    vi.spyOn(capabilitiesApi, "savePreferences").mockResolvedValue({});
    verify = vi.fn<(document: string) => Promise<unknown>>().mockResolvedValue(passed);
    vi.spyOn(api, "post").mockImplementation((path: string, body?: unknown) => {
      if (path === "/agents/studio/skills/verify") return verify((body as { document: string }).document) as never;
      return Promise.reject(new Error(`Unexpected POST ${path}`));
    });
    mocks.personal.mockResolvedValue({ skills: [skill], count: 1 });
    mocks.upload.mockResolvedValue(skill);
    mocks.update.mockResolvedValue(skill);
    mocks.remove.mockResolvedValue(undefined);
  });
  afterEach(() => {
    document.documentElement.classList.remove("dark");
  });

  async function openUpload() {
    const screen = await render(wrap(<StudioCapabilities onCreateWithChat={vi.fn()} />));
    await userEvent.click(screen.getByRole("button", { name: "Upload a skill", exact: true }));
    await expect.element(page.getByRole("complementary", { name: "Verify your skill" })).toBeVisible();
    return screen;
  }

  it("offers skills, connectors and memory only", async () => {
    const screen = await render(
      wrap(<StudioCapabilities onCreateWithChat={vi.fn()} />),
    );
    const tabs = screen.getByRole("tablist", { name: "Capability categories" });
    await expect.element(tabs.getByRole("tab", { name: /^Skills/ })).toHaveAttribute("aria-selected", "true");
    await expect.element(tabs.getByRole("tab", { name: /^MCP Connectors/ })).toBeVisible();
    await expect.element(tabs.getByRole("tab", { name: /^Memory/ })).toBeVisible();
    expect(tabs.getByRole("tab").elements()).toHaveLength(3);
    expect(screen.getByText("Business workflow").query()).toBeNull();
  });

  it("offers chat creation and upload for skills only", async () => {
    const create = vi.fn();
    const screen = await render(
      wrap(<StudioCapabilities onCreateWithChat={create} />),
    );
    await expect
      .element(screen.getByText("Get started with skills"))
      .toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "Create with chat", exact: true }),
    );
    expect(create).toHaveBeenCalledOnce();
    await userEvent.click(
      screen.getByRole("button", { name: "Upload a skill", exact: true }),
    );
    await expect
      .element(page.getByRole("button", { name: "Save skill", exact: true }))
      .toBeDisabled();
    await userEvent.click(
      page.getByRole("button", { name: "Cancel", exact: true }),
    );
    await expect
      .element(screen.getByText("Get started with skills"))
      .toBeVisible();
    await userEvent.click(
      screen.getByRole("tab", { name: /^MCP Connectors/ }),
    );
    await expect.element(screen.getByText("Company docs")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Create with chat", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Upload a skill", exact: true }))
      .not.toBeInTheDocument();
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Search connectors" }),
      "unmatched",
    );
    await expect
      .element(screen.getByText("No connectors match your search"))
      .toBeVisible();
  });

  it("filters skills, opens and saves an edit, turns a skill off and confirms deletion", async () => {
    skills.mockResolvedValue({ skills: [mineRow, builtinRow], count: 2, usage_days: 30 });
    const screen = await render(
      wrap(<StudioCapabilities onCreateWithChat={vi.fn()} />),
    );
    await expect
      .element(screen.getByText("weekly-review", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("make-a-chart", { exact: true })).toBeVisible();
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Search skills" }),
      "missing",
    );
    await expect
      .element(screen.getByText("No skills match your search."))
      .toBeVisible();
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Search skills" }),
      "",
    );
    await userEvent.click(screen.getByRole("switch", { name: "Use make-a-chart in your chats" }));
    await expect.poll(() => vi.mocked(capabilitiesApi.savePreferences).mock.calls.length).toBe(1);
    expect(capabilitiesApi.savePreferences).toHaveBeenCalledWith({ disabled_skills: ["make-a-chart"] });
    await userEvent.click(screen.getByText("weekly-review", { exact: true }));
    await userEvent.fill(
      page.getByRole("textbox", { name: "SKILL.md" }),
      documentText + "\nUse concise bullets.",
    );
    await userEvent.click(
      page.getByRole("button", { name: "Save skill", exact: true }),
    );
    await expect.poll(() => mocks.update.mock.calls.length).toBe(1);
    expect(mocks.update).toHaveBeenCalledWith(
      "s1",
      documentText + "\nUse concise bullets.",
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Actions for weekly-review" }),
    );
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(
      page.getByRole("button", { name: "Cancel", exact: true }),
    );
    expect(mocks.remove).not.toHaveBeenCalled();
    await userEvent.click(
      screen.getByRole("button", { name: "Actions for weekly-review" }),
    );
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(
      page.getByRole("button", { name: "Delete skill", exact: true }),
    );
    await expect.poll(() => mocks.remove.mock.calls.length).toBe(1);
    expect(mocks.remove).toHaveBeenCalledWith("s1");
  });

  it("preserves an invalid draft and lets the user retry", async () => {
    mocks.upload.mockRejectedValueOnce(new Error("Add a description."));
    const close = vi.fn();
    await render(
      wrap(<SkillEditor initialDocument={documentText} onClose={close} />),
    );
    await userEvent.click(
      page.getByRole("button", { name: "Save skill", exact: true }),
    );
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Add a description.");
    await expect
      .element(page.getByRole("textbox", { name: "SKILL.md" }))
      .toHaveValue(documentText);
    expect(close).not.toHaveBeenCalled();
    await userEvent.click(
      page.getByRole("button", { name: "Save skill", exact: true }),
    );
    await expect.poll(() => close.mock.calls.length).toBe(1);
  });

  it("verifies an uploaded SKILL.md before saving the exact document", async () => {
    await openUpload();
    await expect
      .element(page.getByRole("button", { name: "Save skill", exact: true }))
      .toBeDisabled();
    await userEvent.upload(
      page.getByLabelText("Upload SKILL.md and its files"),
      new File([documentText], "SKILL.md", { type: "text/markdown" }),
    );
    await expect.element(page.getByText("Name and description", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("weekly-review");
    await expect.element(page.getByRole("textbox", { name: "Description" })).toHaveValue("Review weekly reports");
    expect(verify).toHaveBeenCalledOnce();
    const checked = verify.mock.calls[0][0] as string;
    expect(checked).toContain("name: weekly-review");
    expect(checked).toContain("Ask for a report. Summarize changes.");
    expect(mocks.upload).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Save skill", exact: true }));
    await expect.poll(() => mocks.upload.mock.calls.length).toBe(1);
    expect(mocks.upload).toHaveBeenCalledWith(checked, []);
    await expect.element(page.getByText("Get started with skills")).toBeVisible();
  });

  it("asks for a new check after an edit and keeps a failed check retryable", async () => {
    verify.mockRejectedValueOnce(new Error("Add YAML frontmatter."));
    await openUpload();
    await userEvent.upload(
      page.getByLabelText("Upload SKILL.md and its files"),
      new File([documentText], "SKILL.md"),
    );
    await expect.element(page.getByText("Add YAML frontmatter.")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Save skill", exact: true }))
      .toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Check again" }));
    await expect.element(page.getByText("Name and description", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Save skill", exact: true }))
      .toBeEnabled();
    await userEvent.fill(page.getByRole("textbox", { name: "Description" }), "Review the weekly report");
    await expect
      .element(page.getByText("You changed the skill. Check again before you save."))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Save skill", exact: true }))
      .toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Check again" }));
    await expect
      .element(page.getByRole("button", { name: "Save skill", exact: true }))
      .toBeEnabled();
    expect(verify.mock.calls[verify.mock.calls.length - 1][0]).toContain('description: "Review the weekly report"');
    await userEvent.click(page.getByRole("button", { name: "Remove SKILL.md" }));
    await expect
      .element(page.getByRole("button", { name: "Save skill", exact: true }))
      .toBeDisabled();
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("accepts 5 MB with its files and rejects anything above the limit", async () => {
    await openUpload();
    const contents = new Uint8Array(MAX_SKILL_BYTES + 1).fill(120);
    // Attach the files in the page: userEvent.upload ships each one through
    // the browser driver, which alone can exceed the test timeout.
    const chooseFiles = (...files: File[]) => {
      const input = page.getByLabelText("Upload SKILL.md and its files").element() as HTMLInputElement;
      const transfer = new DataTransfer();
      for (const file of files) transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    chooseFiles(new File([contents], "SKILL.md"));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("5 MB or smaller together");
    expect(verify).not.toHaveBeenCalled();
    chooseFiles(new File([contents.subarray(0, MAX_SKILL_BYTES)], "SKILL.md"));
    await expect.poll(() => verify.mock.calls.length).toBe(1);
    expect((verify.mock.calls[0][0] as string).length).toBeGreaterThanOrEqual(MAX_SKILL_BYTES);
    // The limit covers SKILL.md and its files together.
    chooseFiles(new File(["code,reason\nD1,Damaged\n"], "refund_reasons.csv"));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("5 MB or smaller together");
    chooseFiles(new File(["x"], "notes.md"), new File(["y"], "SKILL.md"), new File(["z"], "skill.md"));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Choose one SKILL.md, plus any files it refers to.");
  });

  it("tries the unsaved skill on one question and reports the answer, queries and time", async () => {
    mocks.list.mockResolvedValue({ agents: [{ agent_id: "astro" }], count: 1 });
    mocks.createThread.mockResolvedValue({ thread_id: "t-try" });
    mocks.stream.mockImplementation(async (_agent: string, _thread: string, _text: string, options: {
      onEvent: (event: unknown) => void;
    }) => {
      options.onEvent({ type: "part.start", partId: "tool-1", part: { type: "tool", toolName: "semantic_query", toolCallId: "c1" } });
      options.onEvent({ type: "part.start", partId: "text-1", part: { type: "text" } });
      options.onEvent({ type: "part.delta", partId: "text-1", text: "Malang's refund rate was 4.4% last week.", replace: false });
    });
    await openUpload();
    await userEvent.upload(page.getByLabelText("Upload SKILL.md and its files"), new File([documentText], "SKILL.md"));
    await expect.poll(() => verify.mock.calls.length).toBe(1);
    await userEvent.fill(page.getByRole("textbox", { name: "A question to try the skill on" }), "Refund rate in Malang last week?");
    await userEvent.click(page.getByRole("button", { name: "Try the skill" }));
    await expect.element(page.getByText(/Skill used · 1 query · \d+ s/)).toBeVisible();
    await expect.element(page.getByText("Malang's refund rate was 4.4% last week.")).toBeVisible();
    expect(mocks.createThread).toHaveBeenCalledWith("astro", "Try weekly-review");
    const [agent, thread, question, options] = mocks.stream.mock.calls[0];
    expect([agent, thread, question]).toEqual(["astro", "t-try", "Refund rate in Malang last week?"]);
    expect(options.trialSkill.document).toContain("name: weekly-review");
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("keeps reference files beside SKILL.md and sends them with the check and the save", async () => {
    await openUpload();
    await userEvent.upload(page.getByLabelText("Upload SKILL.md and its files"), [
      new File([documentText], "SKILL.md"),
      new File(["code,reason\nD1,Arrived damaged\nD2,Wrong item\nD3,Late\nD4,Other\n"], "refund_reasons.csv"),
    ]);
    await expect.element(page.getByText("4 rows · reference table")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Remove refund_reasons.csv" })).toBeVisible();
    await expect.poll(() => verify.mock.calls.length).toBe(1);
    const sent = (api.post as unknown as { mock: { calls: [string, { files: { name: string; media_type: string }[] }][] } })
      .mock.calls.find(([path]) => path === "/agents/studio/skills/verify")![1];
    expect(sent.files.map(({ name, media_type }) => [name, media_type])).toEqual([["refund_reasons.csv", "text/csv"]]);
    await userEvent.upload(page.getByLabelText("Upload SKILL.md and its files"), new File(["#!/bin/sh"], "run.sh"));
    await expect.element(page.getByRole("alert")).toHaveTextContent("run.sh is not a text file a skill can keep");
    await userEvent.click(page.getByRole("button", { name: "Save skill", exact: true }));
    await expect.poll(() => mocks.upload.mock.calls.length).toBe(1);
    expect(mocks.upload.mock.calls[0][1]).toEqual([
      { name: "refund_reasons.csv", media_type: "text/csv", content: "code,reason\nD1,Arrived damaged\nD2,Wrong item\nD3,Late\nD4,Other\n" },
    ]);
  });

  it("lays out Upload a skill in both themes, with Save reachable at phone width", async () => {
    await openUpload();
    await userEvent.upload(
      page.getByLabelText("Upload SKILL.md and its files"),
      new File([documentText], "SKILL.md"),
    );
    for (const theme of ["light", "dark"]) {
      document.documentElement.classList.toggle("dark", theme === "dark");
      for (const width of [375, 1440]) {
        await page.viewport(width, 900);
        const save = page.getByRole("button", { name: "Save skill", exact: true });
        await expect.element(save).toBeEnabled();
        (save.element() as HTMLElement).scrollIntoView();
        await expect.element(save).toBeInViewport();
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
        await page.screenshot({
          path: `__screenshots__/lakespace-skill-upload-${theme}-${width}.png`,
        });
      }
    }
  });

  it("shows a loading state, then an error with a working retry", async () => {
    let reject!: (error: Error) => void;
    skills.mockReturnValueOnce(
      new Promise((_resolve, rejectPromise) => {
        reject = rejectPromise;
      }),
    );
    const screen = await render(
      wrap(<StudioCapabilities onCreateWithChat={vi.fn()} />),
    );
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Loading your skills");
    reject(new Error("Unavailable"));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Your skills could not be loaded.");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await expect
      .element(screen.getByText("Get started with skills"))
      .toBeVisible();
  });

  it("reflows in both themes across mobile, tablet and desktop widths", async () => {
    const screen = await render(
      wrap(<StudioCapabilities onCreateWithChat={vi.fn()} />),
    );
    await expect
      .element(screen.getByText("Get started with skills"))
      .toBeVisible();
    for (const theme of ["light", "dark"]) {
      document.documentElement.classList.toggle("dark", theme === "dark");
      const tokens = getComputedStyle(document.documentElement);
      for (const [foreground, background] of [
        ["--foreground", "--background"],
        ["--muted-foreground", "--background"],
        ["--primary-foreground", "--primary"],
        ["--foreground", "--card"],
        ["--muted-foreground", "--accent"],
      ]) {
        const ratio = contrast(
          tokens.getPropertyValue(foreground),
          tokens.getPropertyValue(background),
        );
        expect(
          ratio,
          `${theme}: ${foreground} on ${background}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
      for (const width of [375, 768, 1440]) {
        await page.viewport(width, 900);
        await expect
          .element(screen.getByRole("button", { name: "Create with chat", exact: true }))
          .toBeVisible();
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
        if (width !== 768)
          await page.screenshot({
            path: `__screenshots__/lakespace-capabilities-${theme}-${width}.png`,
          });
      }
    }
    await userEvent.click(
      screen.getByRole("button", { name: "Upload a skill", exact: true }),
    );
    await expect.element(page.getByRole("complementary", { name: "Verify your skill" })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1440);
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await expect.element(screen.getByText("Get started with skills")).toBeVisible();
  });

  it("extracts only a complete fenced skill draft", () => {
    expect(extractSkillDraft("```skill\n" + documentText + "\n```")).toBe(
      documentText,
    );
    expect(extractSkillDraft("```skill\n" + documentText)).toBeNull();
    expect(extractSkillDraft("Here is some advice.")).toBeNull();
    const nested = documentText + "\n```sql\nSELECT 1;\n```";
    expect(extractSkillDraft("````skill\n" + nested + "\n````")).toBe(nested);
  });
});

function contrast(foreground: string, background: string) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d")!;
  function luminance(color: string) {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const channels = Array.from(context.getImageData(0, 0, 1, 1).data)
      .slice(0, 3)
      .map((value) => {
        const channel = value / 255;
        return channel <= 0.04045
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4;
      });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  }
  const a = luminance(foreground),
    b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
