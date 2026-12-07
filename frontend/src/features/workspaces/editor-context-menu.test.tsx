import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { EditorContextMenu } from "./editor-context-menu";

function fakeEditor(selected: boolean) {
  const run = vi.fn();
  const editor = {
    focus: vi.fn(),
    getSelection: () => ({
      isEmpty: () => !selected,
      startLineNumber: 2,
      endLineNumber: 8,
    }),
    getAction: vi.fn(() => ({ run })),
  };
  return { editor, run };
}

describe("EditorContextMenu (02w)", () => {
  it("offers Ask Astro first and says what it attaches", async () => {
    const { editor } = fakeEditor(true);
    const onAskAstro = vi.fn();
    const screen = await render(
      <div style={{ position: "relative", width: 800, height: 600 }}>
        <EditorContextMenu
          editor={editor as never}
          anchor={{ x: 100, y: 100 }}
          onClose={vi.fn()}
          onAskAstro={onAskAstro}
          onRunSelection={vi.fn()}
          schema="sales_db"
        />
      </div>,
    );
    const items = screen.getByRole("menuitem");
    await expect.element(items.first()).toHaveTextContent("Ask Astro");
    await items.first().hover();
    await expect
      .element(screen.getByText("Opens Astro with lines 2–8, the file and sales_db as context. Nothing runs."))
      .toBeInTheDocument();
    await items.first().click();
    expect(onAskAstro).toHaveBeenCalledTimes(1);
  });

  it("runs editor actions and keeps selection-only items off without a selection", async () => {
    const { editor, run } = fakeEditor(false);
    const screen = await render(
      <EditorContextMenu
        editor={editor as never}
        anchor={{ x: 10, y: 10 }}
        onClose={vi.fn()}
        onAskAstro={vi.fn()}
        onRunSelection={vi.fn()}
      />,
    );
    await expect.element(screen.getByRole("menuitem", { name: /Run selection/ })).toHaveAttribute("data-disabled");
    await expect.element(screen.getByRole("menuitem", { name: /^Copy/ })).toHaveAttribute("data-disabled");
    await screen.getByRole("menuitem", { name: /Toggle comment/ }).click();
    expect(editor.getAction).toHaveBeenCalledWith("editor.action.commentLine");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps edits off in a read-only file", async () => {
    const { editor } = fakeEditor(true);
    const screen = await render(
      <EditorContextMenu
        editor={editor as never}
        anchor={{ x: 10, y: 10 }}
        onClose={vi.fn()}
        onAskAstro={vi.fn()}
        onRunSelection={vi.fn()}
        readOnly
      />,
    );
    await expect.element(screen.getByRole("menuitem", { name: /^Paste/ })).toHaveAttribute("data-disabled");
    await expect.element(screen.getByRole("menuitem", { name: /^Copy/ })).not.toHaveAttribute("data-disabled");
  });
});
