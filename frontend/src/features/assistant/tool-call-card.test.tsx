import { beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { userEvent } from "vitest/browser";
import { ToolCallCard } from "./tool-call-card";
import type { ToolCallView } from "./types";

const readOnly: ToolCallView = {
  tool_name: "query_execute",
  sql_preview: "SELECT region, SUM(amount) FROM sales GROUP BY region",
  classification: "read_only",
  status: "pending",
};

const destructive: ToolCallView = {
  ...readOnly,
  sql_preview: "DROP TABLE sales",
  classification: "destructive",
};

describe("ToolCallCard", () => {
  // The desktop card (A3); a phone draws PhoneToolCard (P8).
  beforeEach(() => page.viewport(1280, 800));

  it("shows the SQL preview and a textual status label", async () => {
    const { getByText } = await render(
      <ToolCallCard
        toolCall={readOnly}
        toolCallId="tc-1"
        onDecide={() => {}}
      />,
    );
    await expect
      .element(
        getByText("SELECT region, SUM(amount) FROM sales GROUP BY region"),
      )
      .toBeInTheDocument();
    await expect.element(getByText("Awaiting approval")).toBeInTheDocument();
  });

  it("offers Allow and Deny for one call, never a conversation-wide grant", async () => {
    const onDecide = vi.fn();
    const { getByRole, container } = await render(
      <ToolCallCard
        toolCall={destructive}
        toolCallId="tc-1"
        onDecide={onDecide}
      />,
    );
    expect(container.querySelector('[data-slot="checkbox"]')).toBeNull();
    await getByRole("button", { name: "Allow" }).click();
    expect(onDecide).toHaveBeenCalledWith({
      toolCallId: "tc-1",
      decision: "approve",
    });
  });

  it("collects a new-user password only when the user approves", async () => {
    const onDecide = vi.fn();
    const { getByLabelText, getByRole } = await render(
      <ToolCallCard
        toolCall={{
          ...destructive,
          tool_name: "provision_user",
          sql_preview: "Create user maya with default role analyst; password change required.",
        }}
        toolCallId="create-user"
        onDecide={onDecide}
      />,
    );
    const password = getByLabelText("Password for the new user");
    await password.fill("private-marker");
    await getByRole("button", { name: "Allow" }).click();
    expect(onDecide).toHaveBeenCalledWith({
      toolCallId: "create-user",
      decision: "approve",
      secureInput: { password: "private-marker" },
    });
    await expect.element(password).toHaveValue("");
  });

  it("keeps a stage upload file out of the preview and sends it on approval", async () => {
    const onDecide = vi.fn();
    const { getByLabelText, getByRole } = await render(
      <ToolCallCard
        toolCall={{
          ...destructive,
          tool_name: "call_ui_operation",
          sql_preview:
            'POST /api/v1/stages/stage-1/files\n{"file":"Choose a local file"}',
        }}
        toolCallId="stage-upload"
        onDecide={onDecide}
      />,
    );
    const file = new File(["private-file-data"], "data.csv", {
      type: "text/csv",
    });
    await userEvent.upload(getByLabelText("File to upload"), file);
    await getByRole("button", { name: "Allow" }).click();
    expect(onDecide).toHaveBeenCalledWith({
      toolCallId: "stage-upload",
      decision: "approve",
      uploadFile: file,
    });
  });

  it("offers a file chooser for explorer stage uploads", async () => {
    const { getByLabelText } = await render(
      <ToolCallCard
        toolCall={{
          ...destructive,
          tool_name: "call_ui_operation",
          sql_preview:
            'POST /api/v1/explorer/databases/sales/stages/incoming/files\n{"body":{"filename":"reports/data.csv"}}',
        }}
        toolCallId="explorer-upload"
        onDecide={() => {}}
      />,
    );
    await expect.element(getByLabelText("File to upload")).toBeInTheDocument();
  });

  it("sends a deny decision", async () => {
    const onDecide = vi.fn();
    const { getByRole } = await render(
      <ToolCallCard
        toolCall={readOnly}
        toolCallId="tc-1"
        onDecide={onDecide}
      />,
    );
    await getByRole("button", { name: "Deny" }).click();
    expect(onDecide).toHaveBeenCalledWith({
      toolCallId: "tc-1",
      decision: "deny",
    });
  });

  it("hides approval controls once the call is no longer pending", async () => {
    const { container, getByRole } = await render(
      <ToolCallCard
        toolCall={{ ...readOnly, status: "done", result_summary: "42 rows" }}
        toolCallId="tc-1"
        onDecide={() => {}}
      />,
    );
    expect(container.textContent).not.toContain("Deny");
    expect(container.textContent).not.toContain(readOnly.sql_preview);
    getByRole("button", { name: "Show Run query details" }).element().focus();
    await userEvent.keyboard("{Enter}");
    // A3: opening the card shows Input (the SQL) and Output.
    expect(container.textContent).toContain(readOnly.sql_preview);
    expect(container.textContent).toContain("Output42 rows");
  });

  it("does not offer a decision while the tool call has no server id", async () => {
    const { container } = await render(
      <ToolCallCard toolCall={readOnly} onDecide={() => {}} />,
    );
    expect(container.textContent).not.toContain("Deny");
  });

  it("shows a call waiting behind the running one as queued", async () => {
    const { getByText, getByRole } = await render(
      <ToolCallCard toolCall={{ ...readOnly, status: "queued" }} toolCallId="tc-q" onDecide={() => {}} />,
    );
    await expect.element(getByText("Queued")).toBeInTheDocument();
    expect(getByRole("button", { name: "Allow" }).query()).toBeNull();
  });

  it("says under a failed call that Astro retried it", async () => {
    const { getByText } = await render(
      <ToolCallCard
        toolCall={{ ...readOnly, status: "failed", error: "Stopped after 30 s." }}
        toolCallId="tc-f"
        retried={{ purpose: "a date filter on returned_at" }}
      />,
    );
    await expect.element(getByText("Stopped after 30 s.")).toBeInTheDocument();
    await expect.element(getByText("Astro retried with a date filter on returned_at.")).toBeInTheDocument();
  });

  it("surfaces a tool error with alert semantics", async () => {
    const { getByRole } = await render(
      <ToolCallCard
        toolCall={{
          ...readOnly,
          status: "failed",
          error: "Permission denied by engine",
        }}
        toolCallId="tc-1"
        onDecide={() => {}}
      />,
    );
    await expect
      .element(getByRole("alert"))
      .toHaveTextContent("Permission denied by engine");
  });
});
