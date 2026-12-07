import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { AssistantComposer } from "./assistant-composer";

type UploadOptions = { onProgress?: (share: number) => void; signal?: AbortSignal };
const upload = vi.hoisted(() => ({
  calls: [] as { file: File; options: UploadOptions; resolve: (id: string) => void; reject: (e: Error) => void }[],
}));
vi.mock("./upload-client", () => ({
  uploadAttachment: (file: File, options: UploadOptions) =>
    new Promise((resolve, reject) => {
      upload.calls.push({
        file,
        options,
        resolve: (id) => resolve({ upload_id: id, name: file.name, media_type: "text/plain", size_bytes: file.size }),
        reject,
      });
    }),
}));

function pick(input: HTMLInputElement, file: File) {
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("AssistantComposer", () => {
  it("submits a trimmed message and clears the field", async () => {
    const onSendMessage = vi.fn();
    const { getByPlaceholder, getByRole } = await render(
      <AssistantComposer onSendMessage={onSendMessage} />,
    );
    const field = getByPlaceholder("Ask a question or describe a query");
    await field.fill("  how many rows?  ");
    await getByRole("button", { name: "Send message" }).click();

    expect(onSendMessage).toHaveBeenCalledWith("how many rows?");
    await expect.element(field).toHaveValue("");
  });

  it("sends on Enter but not on Shift+Enter", async () => {
    const onSendMessage = vi.fn();
    const { getByPlaceholder } = await render(
      <AssistantComposer onSendMessage={onSendMessage} />,
    );
    const field = getByPlaceholder("Ask a question or describe a query");

    await field.fill("first line");
    await field.element().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(onSendMessage).not.toHaveBeenCalled();

    await field
      .element()
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    expect(onSendMessage).toHaveBeenCalledWith("first line");
  });

  it("swaps Send for Stop while streaming", async () => {
    const onStop = vi.fn();
    const { getByRole } = await render(
      <AssistantComposer onSendMessage={() => {}} streaming onStop={onStop} />,
    );
    await getByRole("button", { name: "Stop generating" }).click();
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("offers no approval-mode setting: queries run without asking", async () => {
    const { getByRole } = await render(<AssistantComposer onSendMessage={() => {}} />);
    expect(getByRole("combobox", { name: /Approval mode/ }).query()).toBeNull();
  });


  it("hides the approval selector when the mode or handler is absent", async () => {
    const { container } = await render(
      <AssistantComposer onSendMessage={() => {}} />,
    );
    expect(container.querySelector('[aria-label^="Approval mode"]')).toBeNull();
  });

  it("uploads a picked file, shows its progress, and sends its id with the message", async () => {
    upload.calls.length = 0;
    const onSendMessage = vi.fn();
    const { getByPlaceholder, getByRole, getByLabelText, getByText } = await render(
      <AssistantComposer onSendMessage={onSendMessage} />,
    );
    pick(
      getByLabelText("Choose files to attach").element() as HTMLInputElement,
      new File(["city,orders\nJakarta,12\n"], "orders.csv", { type: "text/csv" }),
    );
    await expect.element(getByText("orders.csv")).toBeVisible();
    await expect.element(getByText("Uploading 0%")).toBeVisible();
    await getByPlaceholder("Ask a question or describe a query").fill("How many orders?");
    upload.calls[0].options.onProgress?.(0.62);
    await expect.element(getByText("Uploading 62%")).toBeVisible();

    // Send stays on while the file uploads; the message waits for it.
    await getByRole("button", { name: "Send message" }).click();
    expect(onSendMessage).not.toHaveBeenCalled();
    await expect.element(getByRole("button", { name: "Sending when the upload finishes" })).toBeDisabled();
    upload.calls[0].resolve("up_1");

    await expect.poll(() => onSendMessage.mock.calls.length).toBe(1);
    expect(onSendMessage).toHaveBeenCalledWith("How many orders?", [
      { name: "orders.csv", mediaType: "text/plain", uploadId: "up_1" },
    ]);
    expect(getByText("orders.csv").query()).toBeNull();
  });

  it("marks a failed upload and cancels one that is removed", async () => {
    upload.calls.length = 0;
    const { getByRole, getByLabelText, getByText } = await render(
      <AssistantComposer onSendMessage={() => {}} />,
    );
    const input = getByLabelText("Choose files to attach").element() as HTMLInputElement;
    pick(input, new File(["a"], "a.txt", { type: "text/plain" }));
    await expect.element(getByText("a.txt")).toBeVisible();
    upload.calls[0].reject(new Error("The file could not be uploaded."));
    await expect.element(getByText("Upload failed")).toBeVisible();
    // A failed file keeps the message here until it is removed.
    await expect.element(getByRole("button", { name: "Send message" })).toBeDisabled();

    pick(input, new File(["b"], "b.txt", { type: "text/plain" }));
    await expect.element(getByText("b.txt")).toBeVisible();
    await getByRole("button", { name: "Remove b.txt" }).click();
    expect(upload.calls[1].options.signal?.aborted).toBe(true);
  });

  it("refuses a file type Astro cannot read and says why", async () => {
    const onSendMessage = vi.fn();
    const { getByLabelText, getByRole } = await render(
      <AssistantComposer onSendMessage={onSendMessage} />,
    );
    const input = getByLabelText("Choose files to attach").element() as HTMLInputElement;
    const transfer = new DataTransfer();
    transfer.items.add(new File(["x"], "setup.exe"));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(getByRole("alert")).toHaveTextContent("unsupported file type");
    await expect.element(getByRole("button", { name: "Send message" })).toBeDisabled();
  });
});
