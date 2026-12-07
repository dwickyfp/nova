import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import {
  ASSISTANT_TOUR_PROMPT,
  AssistantEmptyState,
} from "./assistant-empty-state";
import type { ThreadView } from "./thread-client";

function thread(overrides: Partial<ThreadView> = {}): ThreadView {
  return {
    thread_id: "t1",
    title: "Working with Custom AI Functions",
    workspace_file_id: null,
    created_at: "2026-09-19T00:00:00Z",
    updated_at: new Date().toISOString(),
    message_count: 3,
    ...overrides,
  };
}

describe("AssistantEmptyState", () => {
  it("greets the user by name and asks how it can help", async () => {
    const { getByText } = await render(
      <AssistantEmptyState userName="Dwicky" />,
    );
    await expect.element(getByText(/^Good (morning|afternoon|evening), Dwicky$/)).toBeInTheDocument();
    await expect
      .element(getByText(/^I'm Astro\. I can explain, write and fix SQL/))
      .toBeInTheDocument();
  });

  it("greets by the hour alone without a name", async () => {
    const { getByText } = await render(<AssistantEmptyState userName={null} />);
    await expect.element(getByText(/^Good (morning|afternoon|evening)$/)).toBeInTheDocument();
  });

  it("sends the tour prompt from the starter action", async () => {
    const onSendMessage = vi.fn();
    const { getByRole } = await render(
      <AssistantEmptyState onSendMessage={onSendMessage} />,
    );
    await getByRole("button", { name: ASSISTANT_TOUR_PROMPT }).click();
    expect(onSendMessage).toHaveBeenCalledWith(ASSISTANT_TOUR_PROMPT);
  });

  it("names the role Astro answers as", async () => {
    const { getByText } = await render(<AssistantEmptyState activeRole="ANALYST" />);
    await expect
      .element(getByText(/look up the data ANALYST can see/))
      .toBeInTheDocument();
  });

  it("caps recent chats at three and opens the full history from View all", async () => {
    const onViewAllChats = vi.fn();
    const threads = ["a", "b", "c", "d"].map((id) =>
      thread({ thread_id: id, title: `Chat ${id}` }),
    );
    const { getByRole, container } = await render(
      <AssistantEmptyState recentThreads={threads} onViewAllChats={onViewAllChats} />,
    );
    expect(container.textContent).toContain("Chat c");
    expect(container.textContent).not.toContain("Chat d");
    await getByRole("button", { name: "View all" }).click();
    expect(onViewAllChats).toHaveBeenCalledTimes(1);
  });

  it("shows role-specific starters and sends the selected prompt", async () => {
    const onSendMessage = vi.fn();
    const screen = await render(
      <AssistantEmptyState
        surfaceTitle="Role ANALYST"
        suggestedActions={[
          { label: "Explain this role", prompt: "Explain the access this role currently has." },
          { label: "Find missing access", prompt: "Why can this role not read orders?" },
        ]}
        onSendMessage={onSendMessage}
      />,
    );
    await expect.element(screen.getByText("Looking at Role ANALYST")).toBeInTheDocument();
    await expect.element(screen.getByText("Try asking")).toBeInTheDocument();
    await screen.getByRole("button", { name: "Find missing access" }).click();
    expect(onSendMessage).toHaveBeenCalledWith("Why can this role not read orders?");
    expect(screen.getByRole("button", { name: ASSISTANT_TOUR_PROMPT }).query()).toBeNull();
  });

  it("omits the starter action when the panel cannot send", async () => {
    const { container } = await render(<AssistantEmptyState />);
    expect(container.querySelector(`button[type="button"]`)).toBeNull();
  });

  it("lists recent chats and opens one on click", async () => {
    const onOpenThread = vi.fn();
    const older = thread({
      thread_id: "t2",
      title: "Set up an automation",
      updated_at: "2026-09-01T00:00:00Z",
    });
    const { getByText } = await render(
      <AssistantEmptyState
        recentThreads={[thread(), older]}
        onOpenThread={onOpenThread}
      />,
    );
    await expect.element(getByText("Recent chats")).toBeInTheDocument();
    await getByText("Set up an automation").click();
    expect(onOpenThread).toHaveBeenCalledWith("t2");
  });

  it("keeps the full title available when a recent chat is shortened", async () => {
    const title =
      "Perbandingan Revenue Gross Margin dan Order Count per Channel";
    const { getByRole } = await render(
      <AssistantEmptyState recentThreads={[thread({ title })]} />,
    );
    const chat = getByRole("button", { name: /Perbandingan Revenue/ });

    expect(chat.element().getAttribute("title")).toBe(title);
    expect(chat.element().textContent).toContain("…");
    expect(chat.element().textContent).not.toContain(title);
    expect(chat.element().textContent).toMatch(/(?:ago|just now)/);
  });

  it("hides the recent list when there is nothing to show", async () => {
    const { container } = await render(
      <AssistantEmptyState recentThreads={[]} />,
    );
    expect(container.textContent).not.toContain("Recent chats");
  });

  it("renders recent chats as inert when no open handler is given", async () => {
    const { getByRole } = await render(
      <AssistantEmptyState recentThreads={[thread()]} />,
    );
    await expect
      .element(
        getByRole("button", { name: /Working with Custom AI Functions/ }),
      )
      .toBeDisabled();
  });
});
