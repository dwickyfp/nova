import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { userEvent } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api-client";
import { CreateWorkspaceDialog } from "./create-workspace-dialog";
import "@/styles/index.css";

describe("CreateWorkspaceDialog", () => {
  it("shares a new workspace with roles and with people by user name", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ roles: ["SALES_READ", "FINANCE"] });
    const post = vi.spyOn(api, "post").mockResolvedValue({
      space: { id: "s1", name: "Sales analytics", kind: "shared", owner: "me", permission: "owner" },
    });
    const put = vi.spyOn(api, "put").mockResolvedValue({ shares: [] });
    const onCreated = vi.fn();
    const screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <CreateWorkspaceDialog open onOpenChange={() => {}} onCreated={onCreated} />
      </QueryClientProvider>,
    );
    await userEvent.fill(screen.getByRole("textbox", { name: "Name" }), "Sales analytics");
    await userEvent.fill(screen.getByRole("textbox", { name: "Add a role" }), "sales");
    await userEvent.click(screen.getByRole("button", { name: "SALES_READ" }));
    await userEvent.click(screen.getByRole("tab", { name: /People/ }));
    await expect.element(screen.getByText("SALES_READ")).not.toBeInTheDocument();
    await userEvent.fill(screen.getByRole("textbox", { name: "Add a person by user name" }), "priya");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Person", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("tab", { name: /People/ })).toHaveTextContent("People1");
    await expect.element(screen.getByRole("tab", { name: /Roles/ })).toHaveTextContent("Roles1");
    await userEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith("/workspaces/spaces", { name: "Sales analytics" });
    expect(put).toHaveBeenCalledWith("/workspaces/spaces/s1/shares", {
      shares: [
        { role: "SALES_READ", permission: "view" },
        { user: "priya", permission: "view" },
      ],
    });
    vi.restoreAllMocks();
  });
});

describe("CreateWorkspaceDialog owner", () => {
  it("names the owner by their preferred name when they set one", async () => {
    vi.spyOn(api, "get").mockImplementation(async (path: string) =>
      path.includes("settings") ? { preferences: { preferred_name: "Dwicky F." } } : { roles: [] },
    );
    const screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <CreateWorkspaceDialog open onOpenChange={() => {}} onCreated={() => {}} />
      </QueryClientProvider>,
    );
    await expect.element(screen.getByText("Dwicky F.")).toBeVisible();
    await expect.element(screen.getByText("DF", { exact: true })).toBeVisible();
    vi.restoreAllMocks();
  });
});
