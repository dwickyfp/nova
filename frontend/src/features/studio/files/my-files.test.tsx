import { beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { typeLine, type MyFile } from "./api";
import "@/styles/index.css";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
  preview: vi.fn(),
  remove: vi.fn(),
  upload: vi.fn(),
  rename: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  myFilesApi: { list: mocks.list, get: mocks.get, preview: mocks.preview, remove: mocks.remove, upload: mocks.upload, rename: mocks.rename },
}));

const { StudioMyFiles } = await import("./my-files");
const { takeChatHandoffs } = await import("../studio-handoff");

function file(over: Partial<MyFile>): MyFile {
  return {
    id: "f1", name: "stores_q3.csv", category: "spreadsheet", type_label: "CSV", size_bytes: 4_800_000,
    rows: 18240, columns: 9, pages: null, sheets: null, width: null, height: null,
    uploaded_at: "2026-11-30T09:12:00Z", updated_at: null, uploaded_in: null,
    used_in: [
      { thread_id: "t1", title: "Why did refunds rise in Surabaya?", used_at: "2026-12-01T09:12:00Z" },
      { thread_id: "t2", title: "Weekly sales memo", used_at: "2026-11-24T09:12:00Z" },
    ],
    last_used_at: "2026-12-01T09:12:00Z", ...over,
  };
}

const files = [
  file({}),
  file({ id: "f2", name: "receipt_scan.jpg", category: "image", type_label: "Image", rows: null, columns: null, width: 1200, height: 1800, used_in: [] }),
  file({ id: "f3", name: "supplier_contract_2026.pdf", category: "document", type_label: "PDF", rows: null, columns: null, pages: 14, used_in: [] }),
];

function wrap(children: React.ReactNode) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <div className="flex h-[800px] flex-col">{children}</div>
    </QueryClientProvider>
  );
}

describe("My files", () => {
  beforeEach(async () => {
    await page.viewport(1440, 900);
    vi.resetAllMocks();
    takeChatHandoffs();
    mocks.list.mockResolvedValue({ files, total_bytes: 0 });
    mocks.get.mockImplementation(async (id: string) => files.find((item) => item.id === id));
    mocks.remove.mockResolvedValue({ deleted: ["f2", "f3"] });
  });

  it("describes a file from what was measured at upload", () => {
    expect(typeLine(files[0])).toBe("CSV · 18,240 rows");
    expect(typeLine(files[1])).toBe("Image · 1200 × 1800");
    expect(typeLine(files[2])).toBe("PDF · 14 pages");
    expect(typeLine(file({ type_label: "JSON", category: "other", rows: null }))).toBe("JSON");
  });

  it("lists files with type counts, used in and filters", async () => {
    const screen = await render(wrap(<StudioMyFiles />));
    await expect.element(screen.getByText("CSV · 18,240 rows")).toBeVisible();
    await expect.element(screen.getByText("Why did refunds rise in Surabaya?")).toBeVisible();
    await expect.element(screen.getByText("+1")).toBeVisible();
    await expect.element(screen.getByText("3 files")).toBeVisible();
    await screen.getByRole("radio", { name: /Images/ }).click();
    await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
    expect(screen.getByText("stores_q3.csv").query()).toBeNull();
  });

  it("selects files and confirms before deleting them", async () => {
    const screen = await render(wrap(<StudioMyFiles />));
    await screen.getByRole("button", { name: "receipt_scan.jpg", exact: true }).hover();
    await screen.getByRole("checkbox", { name: "Select receipt_scan.jpg" }).click();
    await screen.getByRole("checkbox", { name: "Select supplier_contract_2026.pdf" }).click();
    await expect.element(screen.getByText("2 selected")).toBeVisible();
    await screen.getByRole("button", { name: "Delete", exact: true }).click();
    await expect.element(screen.getByRole("alertdialog")).toHaveTextContent("Delete 2 files?");
    await expect.element(screen.getByText("receipt_scan.jpg and supplier_contract_2026.pdf will be deleted from My files.")).toBeVisible();
    await screen.getByRole("button", { name: "Delete 2 files" }).click();
    await vi.waitFor(() => expect(mocks.remove).toHaveBeenCalledWith(["f2", "f3"]));
  });

  it("hands a file to a new chat", async () => {
    const screen = await render(wrap(<StudioMyFiles />));
    await screen.getByRole("button", { name: "Actions for stores_q3.csv" }).click();
    await userEvent.click(screen.getByRole("menuitem", { name: "Ask in new chat" }));
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/studio", search: { view: "chat" } });
    expect(takeChatHandoffs()).toEqual([{ kind: "files", files: [{ id: "f1", name: "stores_q3.csv" }] }]);
  });

  it("shows the empty state with upload and start a chat", async () => {
    mocks.list.mockResolvedValue({ files: [], total_bytes: 0 });
    const screen = await render(wrap(<StudioMyFiles />));
    await expect.element(screen.getByText("No files yet")).toBeVisible();
    await screen.getByRole("button", { name: "Start a chat" }).click();
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/studio", search: { view: "chat" } });
  });

  it("shows the phone list and opens a file as its own page", async () => {
    await page.viewport(390, 844);
    const screen = await render(wrap(<StudioMyFiles />));
    await expect.element(screen.getByRole("radio", { name: /Spreadsheets/ })).toBeVisible();
    await screen.getByRole("button", { name: /^stores_q3\.csv CSV/ }).click();
    await expect.element(screen.getByRole("button", { name: "Back to My files" })).toBeVisible();
    await page.viewport(1440, 900);
  });
});
