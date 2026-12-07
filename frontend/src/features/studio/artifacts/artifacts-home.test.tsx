import { beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ArtifactListItem } from "./api";
import "@/styles/index.css";

const mocks = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), remove: vi.fn() }));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  studioArtifactsApi: { list: mocks.list, create: mocks.create, remove: mocks.remove },
}));

const { ArtifactsHome } = await import("./artifacts-home");

const alice = { principal: "alice", display_name: "Alice Tan", initials: "AT" };

function item(over: Partial<ArtifactListItem>): ArtifactListItem {
  return {
    artifact_id: "a1", kind: "sheet", title: "Q4 store refunds", subtitle: null, revision: 3,
    owner: alice, access: "owner", thread_id: null,
    updated_at: new Date().toISOString(), updated_by: { type: "person", person: alice }, pending_changes: 0, shared_with: [],
    general: "restricted", favorite: false, thumbnail: { kind: "sheet", schema: "sheet/1", body: {}, bindings: [] }, ...over,
  };
}

function wrap(children: React.ReactNode) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <div className="flex h-[800px] flex-col">{children}</div>
    </QueryClientProvider>
  );
}

describe("Artifacts home", () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    await page.viewport(1440, 900);
    mocks.list.mockResolvedValue({
      artifacts: [
        item({}),
        item({ artifact_id: "a2", kind: "doc", title: "Refund policy memo", pending_changes: 2, shared_with: ["FINANCE_ANALYST"] }),
      ],
    });
  });

  it("lists artifacts with kind counts, pending changes and sharing", async () => {
    const onOpen = vi.fn();
    const screen = await render(wrap(<ArtifactsHome onOpen={onOpen} />));
    await expect.element(screen.getByText("Q4 store refunds")).toBeVisible();
    await expect.element(screen.getByText("Pending changes")).toBeVisible();
    await expect.element(screen.getByText("Shared with FINANCE_ANALYST")).toBeVisible();
    await screen.getByRole("radio", { name: /Docs/ }).click();
    expect(screen.getByText("Q4 store refunds").query()).toBeNull();
    await screen.getByRole("button", { name: "Open Refund policy memo" }).click();
    expect(onOpen).toHaveBeenCalledWith("a2");
  });

  it("says when nothing matches a search", async () => {
    const screen = await render(wrap(<ArtifactsHome onOpen={vi.fn()} />));
    await screen.getByRole("textbox", { name: "Search artifacts" }).fill("nothing like this");
    await expect.element(screen.getByText("No artifacts match")).toBeVisible();
  });

  it("shows a phone list with type tabs and a search button", async () => {
    await page.viewport(390, 844);
    const onOpen = vi.fn();
    const screen = await render(wrap(<ArtifactsHome onOpen={onOpen} />));
    await expect.element(screen.getByText("2 artifacts")).toBeVisible();
    await screen.getByRole("radio", { name: "Docs" }).click();
    expect(screen.getByText("Q4 store refunds").query()).toBeNull();
    await screen.getByRole("button", { name: "Search artifacts" }).click();
    await screen.getByRole("textbox", { name: "Search artifacts" }).fill("nothing like this");
    await expect.element(screen.getByText("No artifacts match")).toBeVisible();
    await page.viewport(1440, 900);
  });
});
