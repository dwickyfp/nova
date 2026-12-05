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
import { mentionQuery, slashQuery } from "./composer-menus";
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
  onOpenMemory,
}: {
  onKeyDown?: (e: React.KeyboardEvent) => void;
  onAttachMyFiles?: (files: MyFile[]) => void;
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
        onRemoveAttachment={() => {}}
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

describe("the toolbar", () => {
  it("opens Attach with My files and shows the memory count", async () => {
    const onOpenMemory = vi.fn();
    const onAttachMyFiles = vi.fn();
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
