import "@/styles/index.css";
import { page } from "vitest/browser";
import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { AssistantPanel } from "./assistant-panel";

describe("AssistantPanel", () => {
  it("draws the phone header: Astro, what it looks at and as which role", async () => {
    await page.viewport(390, 844);
    const { getByRole, getByText } = await render(
      <AssistantPanel open onOpenChange={() => {}} title="orders_by_region.sql" activeRole="ANALYST" onNewChat={() => {}} />,
    );
    await expect.element(getByRole("dialog", { name: "Astro" })).toBeInTheDocument();
    const newChat = getByRole("button", { name: "New chat" }).element();
    expect(newChat.getBoundingClientRect().width).toBe(44);
    expect(newChat.querySelector("svg")?.getBoundingClientRect().width).toBe(20);
    await expect.element(getByText("Astro", { exact: true }).last()).toBeVisible();
    await expect.element(getByText("Looking at orders_by_region.sql · ANALYST")).toBeInTheDocument();
  });

  it("renders nothing inline when closed", async () => {
    const { container } = await render(
      <AssistantPanel open={false} onOpenChange={() => {}} />,
    );
    expect(container.textContent).toBe("");
  });

  it("renders inline as a labelled aside on a wide viewport", async () => {
    await page.viewport(1440, 900);
    try {
      const { getByRole } = await render(
        <AssistantPanel open onOpenChange={() => {}} />,
      );
      const panel = getByRole("complementary", { name: "Astro" });
      await expect.element(panel).toBeInTheDocument();
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("renders the shell with the empty state when open", async () => {
    const { getByText, getByRole } = await render(
      <AssistantPanel open onOpenChange={() => {}} />,
    );
    await expect.element(getByText(/^I'm Astro\./)).toBeInTheDocument();
    await expect
      .element(getByRole("button", { name: "Close assistant" }))
      .toBeInTheDocument();
  });

  it("renders caller-supplied transcript content in place of the empty state", async () => {
    const { getByText, container } = await render(
      <AssistantPanel open onOpenChange={() => {}}>
        <p>SELECT 1</p>
      </AssistantPanel>,
    );
    await expect.element(getByText("SELECT 1")).toBeInTheDocument();
    expect(container.textContent).not.toContain("I'm Astro.");
  });

  it("submits a trimmed message and clears the composer", async () => {
    const onSendMessage = vi.fn();
    const { getByPlaceholder, getByRole } = await render(
      <AssistantPanel
        open
        onOpenChange={() => {}}
        onSendMessage={onSendMessage}
      />,
    );
    const field = getByPlaceholder("Ask about this page, your data or SQL");
    await field.fill("  how many rows?  ");
    await getByRole("button", { name: "Send message" }).click();

    expect(onSendMessage).toHaveBeenCalledWith("how many rows?");
    await expect.element(field).toHaveValue("");
  });

  it("keeps Send disabled until the message has content", async () => {
    const onSendMessage = vi.fn();
    const { getByRole, getByPlaceholder } = await render(
      <AssistantPanel
        open
        onOpenChange={() => {}}
        onSendMessage={onSendMessage}
      />,
    );
    const send = getByRole("button", { name: "Send message" });
    await expect.element(send).toBeDisabled();

    await getByPlaceholder("Ask about this page, your data or SQL").fill("   ");
    await expect.element(send).toBeDisabled();
    expect(onSendMessage).not.toHaveBeenCalled();
  });

  it("closes via the header control", async () => {
    const onOpenChange = vi.fn();
    const { getByRole } = await render(
      <AssistantPanel open onOpenChange={onOpenChange} />,
    );
    await getByRole("button", { name: "Close assistant" }).click();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("names the file Astro is looking at and asks about it", async () => {
    // The desktop header; a phone draws the P8 header (tested below).
    await page.viewport(1440, 900);
    const { getByText, getByPlaceholder } = await render(
      <AssistantPanel open onOpenChange={() => {}} title="sales.sql" />,
    );
    await expect.element(getByText("Looking at sales.sql")).toBeInTheDocument();
    await expect.element(getByText("Astro · sales.sql")).toBeInTheDocument();
    await expect
      .element(getByPlaceholder("Ask about this file, your data or SQL"))
      .toBeInTheDocument();
  });

  it("titles the header New chat until the conversation has a title", async () => {
    await page.viewport(1440, 900);
    try {
      const { getByRole } = await render(
        <AssistantPanel open onOpenChange={() => {}} />,
      );
      await expect
        .element(getByRole("heading", { name: "New chat" }))
        .toBeInTheDocument();
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("separates the 52 px header from the transcript with a divider", async () => {
    await page.viewport(1440, 900);
    try {
      const { getByRole } = await render(
        <AssistantPanel open onOpenChange={() => {}} />,
      );
      const header = getByRole("button", { name: "Close assistant" })
        .element()
        .closest("[data-slot=assistant-header]") as HTMLElement;
      expect(header.className).toContain("border-b");
      expect(header.className).toContain("h-[52px]");
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("uses the Astro mark in the header", async () => {
    await render(
      <AssistantPanel open onOpenChange={() => {}} />,
    );

    const mark = document.querySelector<HTMLElement>(
      "[data-slot=astro-mark]",
    );
    expect(mark).not.toBeNull();
    expect(mark?.getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector("[data-slot=logo-mark]")).toBeNull();
  });

  it("gives every desktop header action the same visual slot", async () => {
    await page.viewport(1440, 900);
    const { getByRole } = await render(
      <AssistantPanel
        open
        onOpenChange={() => {}}
        onNewChat={() => {}}
      />,
    );
    const newChat = getByRole("button", { name: "New chat" }).element();
    const close = getByRole("button", { name: "Close assistant" }).element();

    // One 22 px ghost icon button for every header action (SPEC Icon button sm).
    for (const el of [newChat, close]) {
      expect(el.classList.contains("size-[22px]")).toBe(true);
    }
  });

  it("states enterprise data protection under the title", async () => {
    // The desktop header; a phone draws the P8 header (tested below).
    await page.viewport(1440, 900);
    const { getByLabelText } = await render(
      <AssistantPanel open onOpenChange={() => {}} />,
    );
    await expect
      .element(getByLabelText("Enterprise data protection"))
      .toBeInTheDocument();
  });

  it("greets the signed-in user in the empty state", async () => {
    const { getByText } = await render(
      <AssistantPanel open onOpenChange={() => {}} userName="Dwicky" />,
    );
    await expect.element(getByText(/^Good (morning|afternoon|evening), Dwicky$/)).toBeInTheDocument();
  });

  it("offers New chat in the header and fires it", async () => {
    const onNewChat = vi.fn();
    const { getByRole } = await render(
      <AssistantPanel open onOpenChange={() => {}} onNewChat={onNewChat} />,
    );
    await getByRole("button", { name: "New chat" }).click();
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it("shows no history/new-chat controls when the panel has no handlers", async () => {
    // A bare panel (no provider wiring) still renders the shell without
    // reaching for data it cannot fetch.
    const { getByRole, container } = await render(
      <AssistantPanel open onOpenChange={() => {}} />,
    );
    await expect
      .element(getByRole("button", { name: "Close assistant" }))
      .toBeInTheDocument();
    expect(container.querySelector('button[aria-label="New chat"]')).toBeNull();
    expect(
      container.querySelector('button[aria-label="Chat history"]'),
    ).toBeNull();
  });

  it("renders transcript messages instead of the empty state", async () => {
    const { getByText, container } = await render(
      <AssistantPanel
        open
        onOpenChange={() => {}}
        messages={[
          {
            message_id: "m1",
            role: "assistant",
            content: "Revenue is grouped by region.",
            tool_call: null,
            created_at: "2026-09-18T00:00:00Z",
            turn_state: "done",
          },
        ]}
      />,
    );
    await expect
      .element(getByText("Revenue is grouped by region."))
      .toBeInTheDocument();
    expect(container.textContent).not.toContain("I'm Astro.");
  });

  it("swaps Send for Stop while streaming and fires onStop", async () => {
    const onStop = vi.fn();
    const { getByRole } = await render(
      <AssistantPanel open onOpenChange={() => {}} streaming onStop={onStop} />,
    );
    await getByRole("button", { name: "Stop generating" }).click();
    expect(onStop).toHaveBeenCalled();
  });

  it("states that the assistant backend is not connected instead of offering a dead send", async () => {
    const { getByText, getByRole } = await render(
      <AssistantPanel open onOpenChange={() => {}} disabled />,
    );
    await expect
      .element(
        getByText(
          "The assistant backend is not connected yet. This panel is read-only until it is.",
        ),
      )
      .toBeInTheDocument();
    await expect
      .element(getByRole("button", { name: "Send message" }))
      .toBeDisabled();
  });

  it("does not show a permissions banner", async () => {
    const { getByRole } = await render(
      <AssistantPanel open onOpenChange={() => {}} />,
    );
    expect(
      getByRole("button", { name: "Reset permissions" }).query(),
    ).toBeNull();
    expect(document.body.textContent).not.toContain("Reset permissions");
    expect(document.body.textContent).not.toContain(
      "Read-only queries are allowed in this conversation.",
    );
  });

  it("applies the given width inline and shows the resize handle", async () => {
    await page.viewport(1440, 900);
    try {
      const { getByRole, container } = await render(
        <AssistantPanel
          open
          onOpenChange={() => {}}
          width={512}
          onResize={() => {}}
        />,
      );
      const aside = container.querySelector("#assistant-panel") as HTMLElement;
      expect(aside.style.width).toBe("512px");
      await expect
        .element(getByRole("separator", { name: "Resize assistant panel" }))
        .toBeInTheDocument();
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("omits the resize handle when no resize handler is given", async () => {
    await page.viewport(1440, 900);
    try {
      const { container } = await render(
        <AssistantPanel open onOpenChange={() => {}} />,
      );
      expect(
        container.querySelector('[aria-label="Resize assistant panel"]'),
      ).toBeNull();
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("follows the pointer during a drag and commits the clamped width", async () => {
    await page.viewport(1440, 900);
    const onResize = vi.fn();
    try {
      const { getByRole, container } = await render(
        <AssistantPanel
          open
          onOpenChange={() => {}}
          width={400}
          onResize={onResize}
        />,
      );
      const handle = getByRole("separator", {
        name: "Resize assistant panel",
      }).element();
      const aside = container.querySelector("#assistant-panel") as HTMLElement;

      handle.dispatchEvent(
        new PointerEvent("pointerdown", { clientX: 1000, bubbles: true }),
      );
      // Drag left by 80px: a right-anchored panel widens to 480 while dragging.
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 920 }));
      await vi.waitFor(() => expect(aside.style.width).toBe("480px"));

      window.dispatchEvent(new PointerEvent("pointerup", { clientX: 920 }));
      await vi.waitFor(() => expect(onResize).toHaveBeenCalledWith(480));
    } finally {
      await page.viewport(375, 800);
    }
  });
  describe("beside a workspace file (02b)", () => {
    it("says it sees the file as the active role and keeps the composer to one row", async () => {
      const { getByText, getByPlaceholder, getByRole } = await render(
        <AssistantPanel
          open
          onOpenChange={() => {}}
          title="orders_by_region.sql"
          activeRole="ANALYST"
          fileReview={{ change: null }}
          onNewChat={() => {}}
        />,
      );
      await expect.element(getByText("Sees this file · as ANALYST")).toBeInTheDocument();
      const header = getByRole("button", { name: "Close assistant" })
        .element()
        .closest("[data-slot=assistant-header]") as HTMLElement;
      expect(header.className).toContain("h-[50px]");
      await expect.element(getByRole("button", { name: "New chat" })).toBeInTheDocument();
      await expect.element(getByPlaceholder("Ask about this file")).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("Astro can make mistakes");
      expect(document.querySelector('[aria-label="Add file"]')).toBeNull();
    });

    it("shows the proposed change as a card whose Accept and Reject reach the editor review", async () => {
      const onAccept = vi.fn();
      const onReject = vi.fn();
      const { getByRole, getByLabelText } = await render(
        <AssistantPanel
          open
          onOpenChange={() => {}}
          title="orders_by_region.sql"
          fileReview={{
            change: { fileName: "orders_by_region.sql", added: 2, removed: 1, onAccept, onReject },
          }}
          messages={[
            {
              message_id: "u1",
              role: "user",
              content: "Is this right for last quarter?",
              tool_call: null,
              created_at: "2026-12-05T00:00:00Z",
              turn_state: "done",
            },
          ]}
        />,
      );
      const card = getByLabelText("Astro's changes to orders_by_region.sql");
      await expect.element(card).toHaveTextContent("+2");
      await expect.element(card).toHaveTextContent("−1");
      await getByRole("button", { name: "Accept" }).click();
      await getByRole("button", { name: "Reject" }).click();
      expect(onAccept).toHaveBeenCalledOnce();
      expect(onReject).toHaveBeenCalledOnce();
      const bubble = document.querySelector<HTMLElement>("[data-slot=user-bubble]");
      // Questions are lake bubbles here, not the muted A2 bubble.
      expect(bubble?.closest("[data-file-review]")?.className).toContain("[&_[data-slot=user-bubble]]:bg-lake");
    });
  });
});
