import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/styles/index.css";
import { semanticViewsApi } from "@/features/intelligence/semantic-views-api";
import { Composer } from "./studio-composer";
import { capabilitiesApi } from "./capabilities-api";
import { myFilesApi, type MyFile } from "./files/api";
import { stageAttachApi, stageFileBlob, stageFileRefusal, type StagePick } from "./stage-attach";
import { mentionQuery, slashQuery } from "./composer-menus";
import { AttachmentRefused, checkAttachment, readingMeta, type FileInProgress } from "./studio-attachments";
import { matchCommands, researchQuestion, type StudioCommand } from "./studio-commands";

const skill = (name: string, source: "mine" | "shared" | "builtin", enabled = true) => ({
  skill_id: source === "mine" ? `s-${name}` : null,
  name,
  description: `${name} description`,
  source,
  shared_with: source === "shared" ? "Finance" : null,
  read_only: source !== "mine",
  enabled,
  used_30d: 4,
});
const file = (id: string, name: string): MyFile => ({
  id,
  name,
  category: "spreadsheet",
  type_label: "CSV",
  size_bytes: 4_800_000,
  rows: 18240,
  columns: null,
  pages: null,
  sheets: null,
  width: null,
  height: null,
  uploaded_at: "2026-11-30T02:00:00Z",
  updated_at: "2026-11-30T02:00:00Z",
  uploaded_in: { thread_id: "t6", title: "Supplier delay root cause" },
  used_in: [{ thread_id: "t6", title: "Supplier delay root cause", used_at: "2026-11-30T02:00:00Z" }],
  last_used_at: "2026-11-30T02:00:00Z",
});

function Harness({
  onKeyDown = () => {},
  onAttachMyFiles,
  onAttachStageFiles,
  onOpenMemory,
  filesInProgress,
  onRetryFile,
  onDismissFile,
}: {
  filesInProgress?: FileInProgress[];
  onRetryFile?: (id: string) => void;
  onDismissFile?: (id: string) => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
  onAttachMyFiles?: (files: MyFile[]) => void;
  onAttachStageFiles?: (picks: StagePick[]) => void;
  onOpenMemory?: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState("");
  return (
    <div style={{ display: "flex", flexDirection: "column", height: 640 }}>
      <button type="button">Elsewhere</button>
      <div data-testid="welcome" style={{ marginTop: "auto" }}>
        <h1>Good evening, alice</h1>
      </div>
      <Composer
        ref={ref}
        value={value}
        onChange={setValue}
        onKeyDown={onKeyDown}
        onSend={() => {}}
        onStop={() => {}}
        readingFiles={false}
        attachments={[]}
        onAddFiles={() => {}}
        onAttachMyFiles={onAttachMyFiles}
        onAttachStageFiles={onAttachStageFiles}
        onRemoveAttachment={() => {}}
        filesInProgress={filesInProgress}
        onRetryFile={onRetryFile}
        onDismissFile={onDismissFile}
        onOpenMemory={onOpenMemory}
        streaming={false}
        disabled={false}
        agent={null}
        agents={[]}
        onSelectAgent={() => {}}
        agentPicker={false}
        threadId="t6"
        role="ANALYST"
      />
    </div>
  );
}

async function mount(props: Parameters<typeof Harness>[0] = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Harness {...props} />
    </QueryClientProvider>,
  );
}

const box = () => page.getByRole("textbox", { name: "Message Astro" });
const rect = (el: Element) => {
  const { x, y, width, height } = el.getBoundingClientRect();
  return { x, y, width, height };
};

beforeEach(() => {
  vi.spyOn(capabilitiesApi, "skills").mockResolvedValue({
    skills: [
      skill("retail-refunds", "mine"),
      skill("draft-store-email", "mine", false),
      skill("board-deck-style", "shared"),
      skill("Make a chart", "builtin"),
    ],
    count: 4,
    usage_days: 30,
  });
  vi.spyOn(capabilitiesApi, "memorySummary").mockResolvedValue({ count: 12, enabled: true });
  vi.spyOn(semanticViewsApi, "list").mockResolvedValue([
    { id: "sv1", name: "sales_semantic" },
    { id: "sv2", name: "finance_semantic", metric_names: ["margin_by_category"] },
  ] as unknown as Awaited<ReturnType<typeof semanticViewsApi.list>>);
  vi.spyOn(myFilesApi, "list").mockResolvedValue({
    files: [file("f1", "stores_q3.csv"), file("f2", "delivery_log_nov.csv")],
    total_bytes: 9_600_000,
  });
  vi.spyOn(stageAttachApi, "availability").mockResolvedValue({ available: true, max_bytes: 2_097_152, reason: null });
  vi.spyOn(stageAttachApi, "stages").mockResolvedValue({
    stages: [
      { id: "stg-1", name: "sales_stage", database_name: "sales", schema_name: "public" },
      { id: "stg-2", name: "finance_stage", database_name: "finance", schema_name: "public" },
    ],
  });
  vi.spyOn(stageAttachApi, "files").mockImplementation(async (stageId: string, prefix: string) => {
    if (stageId === "stg-2") throw new Error("role ANALYST lacks READ on stage finance.public.finance_stage");
    if (prefix === "terms") return { files: [{ name: "sla_terms.pdf", size: 640_000, last_modified: null, is_dir: false }] };
    return {
      files: [
        { name: "terms", size: 0, last_modified: null, is_dir: true },
        { name: "stores_q3.csv", size: 18_000, last_modified: null, is_dir: false },
        { name: "full_export.csv", size: 4_800_000, last_modified: null, is_dir: false },
        { name: "loads.parquet", size: 9_000, last_modified: null, is_dir: false },
      ],
    };
  });
});
afterEach(() => vi.restoreAllMocks());

describe("typed menus", () => {
  const commands: StudioCommand[] = [
    { name: "/side", description: "Side question", group: "Commands" },
    { name: "/create-skill-with-chat", description: "Skill", group: "Commands" },
    { name: "/fork", description: "Fork", group: "Commands" },
  ];

  it("reads a single slash word and the @word at the caret", () => {
    expect(slashQuery("/cre")).toBe("cre");
    expect(slashQuery("/")).toBe("");
    expect(slashQuery("/create-skill-with-chat ")).toBeNull();
    expect(slashQuery("hello /x")).toBeNull();
    expect(mentionQuery("Break this down using @fin", 26)).toEqual({ query: "fin", start: 22 });
    expect(mentionQuery("mail@example.com", 16)).toBeNull();
    expect(mentionQuery("@sales then more", 3)).toEqual({ query: "sa", start: 0 });
  });

  it("puts prefix matches before substring matches", () => {
    expect(matchCommands("", commands).map((c) => c.name)).toEqual(["/side", "/create-skill-with-chat", "/fork"]);
    expect(matchCommands("s", commands).map((c) => c.name)).toEqual(["/side", "/create-skill-with-chat"]);
    expect(matchCommands("FO", commands).map((c) => c.name)).toEqual(["/fork"]);
    expect(matchCommands("zzz", commands)).toEqual([]);
  });

  it("reads the question after /deep-research", () => {
    expect(researchQuestion("/deep-research Why did supplier delays rise?")).toBe("Why did supplier delays rise?");
    expect(researchQuestion("  /deep-research  ")).toBe("");
    expect(researchQuestion("/deep-researcher x")).toBeNull();
    expect(researchQuestion("Tell me about /deep-research")).toBeNull();
  });
});

describe("the / skills menu", () => {
  it("floats above the composer, groups the skills you use and drops turned-off ones", async () => {
    const screen = await mount();
    const welcome = screen.getByTestId("welcome").element();
    const composer = box().element();
    const before = { welcome: rect(welcome), composer: rect(composer) };

    await userEvent.fill(box(), "/");
    const option = page.getByRole("option", { name: /^retail-refunds/ });
    await expect.element(option).toBeVisible();
    expect(rect(welcome)).toEqual(before.welcome);
    expect(rect(composer)).toEqual(before.composer);
    const menu = page.getByTestId("studio-command-menu").element();
    // Measured once the open animation has settled.
    await expect.poll(() => getComputedStyle(menu).transform).toBe("none");
    expect(menu.getBoundingClientRect().bottom).toBeLessThanOrEqual(composer.getBoundingClientRect().top);
    for (const group of ["Your skills", "Shared by your team", "Built-in"])
      await expect.element(page.getByRole("group", { name: group })).toBeVisible();
    expect(page.getByRole("option", { name: /draft-store-email/ }).query()).toBeNull();
    await expect.element(page.getByTestId("skill-preview")).toHaveTextContent("retail-refunds description");
    await expect.element(page.getByRole("button", { name: "Manage skills in Capabilities" })).toBeVisible();

    await userEvent.fill(box(), "/deep");
    await expect.element(page.getByRole("option", { name: /^\/deep-research/ })).toBeVisible();
    await userEvent.fill(box(), "/nothing-like-this");
    await expect.element(page.getByText("No skills match")).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    expect(rect(composer)).toEqual(before.composer);
  });

  it("is driven from the keyboard and keeps focus in the message box", async () => {
    const onKeyDown = vi.fn();
    await mount({ onKeyDown });
    await userEvent.fill(box(), "/");
    await expect.element(page.getByRole("listbox", { name: "Skills" })).toBeVisible();

    const textarea = box().element();
    const first = page.getByRole("option", { name: /^retail-refunds/ }).element();
    expect(textarea.getAttribute("aria-controls")).toBe(page.getByRole("listbox").element().id);
    expect(textarea.getAttribute("aria-activedescendant")).toBe(first.id);

    await userEvent.keyboard("{ArrowDown}");
    const second = page.getByRole("option", { name: /^board-deck-style/ }).element();
    expect(textarea.getAttribute("aria-activedescendant")).toBe(second.id);
    await userEvent.keyboard("{ArrowUp}");
    expect(textarea.getAttribute("aria-activedescendant")).toBe(first.id);

    await userEvent.keyboard("{Enter}");
    await expect.element(box()).toHaveValue("/retail-refunds ");
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(textarea);
    // Choosing a skill does not send the message.
    expect(onKeyDown).not.toHaveBeenCalled();

    await userEvent.fill(box(), "/cre");
    await userEvent.keyboard("{Tab}");
    await expect.element(box()).toHaveValue("/create-skill-with-chat ");

    // With the list dismissed, Enter goes back to the composer's own handler.
    await userEvent.fill(box(), "/r");
    await userEvent.keyboard("{Escape}");
    await userEvent.keyboard("{Enter}");
    expect(onKeyDown).toHaveBeenCalled();
  });

  it("selects with the mouse and closes on blur", async () => {
    await mount();
    await userEvent.fill(box(), "/");
    await userEvent.click(page.getByRole("option", { name: /^Make a chart/ }));
    await expect.element(box()).toHaveValue("/Make a chart ");
    expect(document.activeElement).toBe(box().element());

    await userEvent.fill(box(), "/");
    await expect.element(page.getByRole("listbox")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Elsewhere" }));
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
  });
});

describe("the @ mention menu", () => {
  it("offers semantic views and files, never tables, and attaches a picked file", async () => {
    const onAttachMyFiles = vi.fn();
    // The desktop menu (L2); phones open the Mention sheet (M4).
    await page.viewport(1280, 900);
    await mount({ onAttachMyFiles });
    await userEvent.fill(box(), "Break this down using @");
    const listbox = page.getByRole("listbox", { name: "Semantic views and files" });
    await expect.element(listbox).toBeVisible();
    await expect.element(page.getByText("Semantic views", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Files", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/so tables are not listed/)).toBeVisible();
    await expect.element(page.getByText("Only what ANALYST can read")).toBeVisible();
    await expect.element(page.getByRole("option", { name: /stores_q3\.csv.*In this chat/ })).toBeVisible();

    await userEvent.type(box(), "fin");
    // L2: the view, then its metrics by name.
    await expect.element(page.getByRole("option").first()).toHaveTextContent("finance_semanticSemantic view");
    await expect.element(page.getByRole("option", { name: /finance_semantic\.margin_by_category.*Metric/ })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(box()).toHaveValue("Break this down using @finance_semantic ");

    await userEvent.type(box(), "and @deliv");
    await userEvent.keyboard("{Enter}");
    expect(onAttachMyFiles).toHaveBeenCalledWith([expect.objectContaining({ id: "f2" })]);
    await expect.element(box()).toHaveValue("Break this down using @finance_semantic and ");

    await userEvent.type(box(), "@margin");
    await userEvent.keyboard("{Enter}");
    await expect.element(box()).toHaveValue("Break this down using @finance_semantic and @finance_semantic.margin_by_category ");
  });
});

describe("on a phone", () => {
  it("opens the Mention sheet from @ and keeps its search in step with the message (M4)", async () => {
    const onAttachMyFiles = vi.fn();
    await page.viewport(390, 764);
    await mount({ onAttachMyFiles });
    await userEvent.fill(box(), "Break this down using @fin");
    const sheet = page.getByRole("dialog", { name: "Mention" });
    await expect.element(sheet).toBeVisible();
    const search = sheet.getByRole("searchbox", { name: "Search mentions" });
    await expect.element(search).toHaveValue("fin");
    await expect.element(sheet.getByRole("button", { name: /^finance_semantic\.margin_by_category/ })).toHaveTextContent("Metric");
    await userEvent.fill(search, "fina");
    // The message sits behind the modal sheet, so it is read directly.
    const message = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Astro"]')?.value;
    await expect.poll(message).toBe("Break this down using @fina");
    await sheet.getByRole("button", { name: /^finance_semantic Semantic view/ }).click();
    await expect.element(box()).toHaveValue("Break this down using @finance_semantic ");
    await expect.element(sheet).not.toBeInTheDocument();
  });

  it("opens Add to this chat from Attach (M3)", async () => {
    const onAttachMyFiles = vi.fn();
    await page.viewport(390, 764);
    await mount({ onAttachMyFiles });
    await page.getByRole("button", { name: "Attach" }).click();
    const sheet = page.getByRole("dialog", { name: "Add to this chat" });
    await expect.element(sheet.getByRole("button", { name: /^Upload from device/ })).toBeVisible();
    await expect.element(sheet.getByRole("button", { name: /^Take a photo/ })).toBeVisible();
    await expect.element(sheet.getByText("Files stay in this chat. They are not added to your data.")).toBeVisible();
    await sheet.getByRole("button", { name: /^From My files/ }).click();
    await expect.element(sheet).not.toBeInTheDocument();
    await expect.element(page.getByRole("dialog", { name: /My files/ })).toBeVisible();
  });

  it("names the stages the role can read in the From a stage row (M3)", async () => {
    await page.viewport(390, 764);
    await mount({ onAttachMyFiles: vi.fn(), onAttachStageFiles: vi.fn() });
    await page.getByRole("button", { name: "Attach" }).click();
    const sheet = page.getByRole("dialog", { name: "Add to this chat" });
    const row = sheet.getByRole("button", { name: /^From a stage/ });
    await expect.element(row).toHaveTextContent("@sales_stage, @finance_stage");
    await row.click();
    await expect.element(page.getByRole("dialog", { name: "Attach from a stage" })).toBeVisible();
  });
});

describe("From a stage (F4)", () => {
  async function openPicker(onAttachStageFiles = vi.fn()) {
    await page.viewport(1280, 900);
    await mount({ onAttachMyFiles: vi.fn(), onAttachStageFiles });
    await page.getByRole("button", { name: "Attach" }).click();
    await page.getByRole("menuitem", { name: "From a stage" }).click();
    const dialog = page.getByRole("dialog", { name: "Attach from a stage" });
    await expect.element(dialog).toBeVisible();
    return dialog;
  }
  async function pickStage(dialog: ReturnType<typeof page.getByRole>, name: string) {
    await dialog.getByRole("combobox", { name: "Stage" }).click();
    await page.getByRole("option", { name }).click();
  }

  it("attaches an allowed file and a file from a folder, and not one over the limit", async () => {
    const onAttachStageFiles = vi.fn();
    const dialog = await openPicker(onAttachStageFiles);
    await pickStage(dialog, "@sales_stage");
    await expect.element(dialog.getByText("4.6 MB · Over 32 KB")).toBeVisible();
    await expect.element(dialog.getByRole("checkbox", { name: /full_export\.csv/ })).toBeDisabled();
    await expect.element(dialog.getByText("9 KB · This type cannot be attached")).toBeVisible();
    await dialog.getByRole("checkbox", { name: /stores_q3\.csv/ }).click();
    await dialog.getByRole("button", { name: "terms" }).click();
    await dialog.getByRole("checkbox", { name: /sla_terms\.pdf/ }).click();
    await expect.element(dialog.getByText("2 selected")).toBeVisible();
    await dialog.getByRole("button", { name: "Attach 2 files" }).click();
    expect(onAttachStageFiles).toHaveBeenCalledWith([
      expect.objectContaining({ stage: expect.objectContaining({ id: "stg-1" }), path: "stores_q3.csv" }),
      expect.objectContaining({ stage: expect.objectContaining({ id: "stg-1" }), path: "terms/sla_terms.pdf" }),
    ]);
  });

  it("says when the role cannot read a stage's files and lists none", async () => {
    const dialog = await openPicker();
    await pickStage(dialog, "@finance_stage");
    await expect.element(dialog.getByRole("alert")).toHaveTextContent(
      "Your role cannot read the files in @finance_stage. role ANALYST lacks READ on stage finance.public.finance_stage",
    );
    expect(dialog.getByRole("checkbox").query()).toBeNull();
  });

  it("applies the composer's type and size limits", () => {
    expect(stageFileRefusal({ name: "terms.pdf", size: 2_097_152 })).toBeNull();
    expect(stageFileRefusal({ name: "terms.pdf", size: 2_097_153 })).toBe("Over 2 MB");
    expect(stageFileRefusal({ name: "notes.csv", size: 32_769 })).toBe("Over 32 KB");
    expect(stageFileRefusal({ name: "notes.csv", size: 0 })).toBe("Empty");
    expect(stageFileRefusal({ name: "batch.parquet", size: 10 })).toBe("This type cannot be attached");
    // A gateway limit below the composer's is the cap.
    expect(stageFileRefusal({ name: "terms.pdf", size: 1_500_000 }, 1_048_576)).toBe("Over 1 MB");
    expect(stageFileRefusal({ name: "notes.csv", size: 20_000 }, 1_048_576)).toBeNull();
  });

  it("keeps the row, turned off with the reason, where the workspace cannot read stage files", async () => {
    const reason = "Files cannot be read from a stage into a chat on this workspace yet";
    vi.mocked(stageAttachApi.availability).mockResolvedValue({ available: false, max_bytes: null, reason });
    await page.viewport(1280, 900);
    await mount({ onAttachMyFiles: vi.fn(), onAttachStageFiles: vi.fn() });
    await page.getByRole("button", { name: "Attach" }).click();
    const row = page.getByRole("menuitem", { name: /From a stage/ });
    await expect.element(row).toHaveAttribute("data-disabled");
    await expect.element(row).toHaveTextContent("Not available");
    await expect.element(row).toHaveAttribute("title", reason);
    await userEvent.keyboard("{Escape}");

    await page.viewport(390, 764);
    await expect.element(page.getByRole("button", { name: "Attach" })).toBeVisible();
    await page.getByRole("button", { name: "Attach" }).click();
    const sheetRow = page.getByRole("dialog", { name: "Add to this chat" }).getByRole("button", { name: /^From a stage/ });
    await expect.element(sheetRow).toBeDisabled();
    await expect.element(sheetRow).toHaveTextContent(reason);
    expect(stageAttachApi.stages).not.toHaveBeenCalled();
  });

  it("reads the file under the role and gives the stage's reason when it refuses", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "sla_terms.pdf is larger than 2 MB, the limit for a chat attachment" }), { status: 413 }),
    );
    const stage = { id: "stg-1", name: "sales_stage", database_name: "sales", schema_name: "public" };
    await expect(stageFileBlob({ stage, path: "terms/sla_terms.pdf" })).rejects.toThrow(
      "sla_terms.pdf is larger than 2 MB, the limit for a chat attachment",
    );
    expect(String(fetched.mock.calls[0][0])).toMatch(/\/stages\/stg-1\/attachment\/terms\/sla_terms\.pdf$/);
  });
});

describe("the toolbar", () => {
  it("opens Attach with My files and shows the memory count", async () => {
    const onOpenMemory = vi.fn();
    const onAttachMyFiles = vi.fn();
    // The memory count is a desktop control; phones and tablets leave it out (M1, M6).
    await page.viewport(1280, 900);
    await mount({ onOpenMemory, onAttachMyFiles });
    const memory = page.getByRole("button", { name: "Astro remembers 12 things about you" });
    await expect.element(memory).toHaveTextContent("12");
    await memory.click();
    expect(onOpenMemory).toHaveBeenCalledOnce();

    await page.getByRole("button", { name: "Attach" }).click();
    await expect.element(page.getByRole("menuitem", { name: "Upload from computer" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: /From My files.*2 files/ })).toBeVisible();
    await page.getByRole("menuitem", { name: /From My files/ }).click();
    const dialog = page.getByRole("dialog", { name: "Attach from My files" });
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Attach file" })).toBeDisabled();
    await dialog.getByRole("checkbox").first().click();
    await dialog.getByRole("checkbox").nth(1).click();
    await expect.element(dialog.getByText("2 selected")).toBeVisible();
    await dialog.getByRole("button", { name: "Attach 2 files" }).click();
    expect(onAttachMyFiles).toHaveBeenCalledWith([
      expect.objectContaining({ id: "f1" }),
      expect.objectContaining({ id: "f2" }),
    ]);
    await expect.element(dialog).not.toBeInTheDocument();
    expect(page.getByRole("button", { name: /Deep research/ }).query()).toBeNull();
  });
});

describe("files being read and files not added (L3b)", () => {
  it("names the size limit and keeps a reading card with its progress", async () => {
    const big = new File([new Uint8Array(2_200_000)], "Audit 2025 full.pdf");
    expect(() => checkAttachment(big)).toThrow(AttachmentRefused);
    try {
      checkAttachment(big);
    } catch (error) {
      expect((error as AttachmentRefused).meta).toBe("Over 2 MB · not added");
    }
    expect(readingMeta(640_000, 1_992_294)).toBe("Reading · 0.6 of 1.9 MB");
    expect(readingMeta(12_288, 30_720)).toBe("Reading · 12 of 30 KB");
  });

  it("shows a reading card and a red card that can be dismissed or tried again", async () => {
    const dismiss = vi.fn();
    const retry = vi.fn();
    const screen = await mount({
      filesInProgress: [
        { id: "r1", name: "Kontrak Sinar Pangan.pdf", state: "reading", loaded: 640_000, total: 1_992_294 },
        { id: "x1", name: "Audit 2025 full.pdf", state: "refused", meta: "Over 2 MB · not added", message: "Audit 2025 full.pdf: file must be 2 MB or smaller." },
        { id: "x2", name: "broken.png", state: "refused", meta: "Could not be read · not added", message: "broken.png: file could not be read.", file: new File(["x"], "broken.png") },
      ],
      onDismissFile: dismiss,
      onRetryFile: retry,
    });
    await expect.element(screen.getByText("Reading · 0.6 of 1.9 MB")).toBeVisible();
    await expect.element(screen.getByText("Over 2 MB · not added")).toBeVisible();
    await expect.element(screen.getByRole("status").filter({ hasText: "file must be 2 MB" })).toBeInTheDocument();
    await screen.getByRole("button", { name: "Remove Audit 2025 full.pdf" }).click();
    expect(dismiss).toHaveBeenCalledWith("x1");
    await screen.getByRole("button", { name: "Try broken.png again" }).click();
    expect(retry).toHaveBeenCalledWith("x2");
  });
});
