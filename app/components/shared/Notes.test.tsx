// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { NoteWithAuthor } from "~/lib/notes";
import { deferred, renderInApp } from "~/test/components-harness";
import { Notes } from "./Notes";

const note = (id: string, content: string, createdBy = "u1", authorName: string | null = "Ann") =>
  ({ id, content, createdBy, authorName, createdAt: new Date("2026-03-05T12:00:00Z"), updatedAt: new Date("2026-03-05T12:00:00Z") }) as unknown as NoteWithAuthor;

/** A server that keeps notes. `whenCreating` can delay or refuse a new one, `whenChanging` an edit or delete. */
function setup(props: Partial<ComponentProps<typeof Notes>> = {}, whenCreating?: () => unknown, whenChanging?: () => unknown) {
  let stored = [...(props.initialNotes ?? [])];
  const app = renderInApp(
    <Notes entityType="order" entityId="5" currentUserId="u1" currentUserName="Ann" {...props} />,
    {
      respond: async ({ fields }) => {
        if (fields.intent === "createNote") {
          const refusal = await whenCreating?.();
          if (refusal) return refusal;
          stored = [note("new", fields.content), ...stored];
          return { note: stored[0] };
        }
        if (fields.intent !== "getNotes") {
          const refusal = await whenChanging?.();
          if (refusal) return refusal;
        }
        if (fields.intent === "deleteNote") stored = stored.filter((n) => n.id !== fields.noteId);
        if (fields.intent === "updateNote") stored = stored.map((n) => (n.id === fields.noteId ? { ...n, content: fields.content } : n));
        return fields.intent === "getNotes" ? { notes: stored } : { success: true };
      },
    },
  );
  const sent = (intent: string) => app.submissions.filter((s) => s.fields.intent === intent).map((s) => s.fields);
  return { ...app, sent, click: (name: string) => app.user.click(screen.getByRole("button", { name })) };
}
const editor = () => screen.getByPlaceholderText("Enter your note...");
const editorClosed = () =>
  waitFor(() => expect(screen.queryByPlaceholderText("Enter your note...")).not.toBeInTheDocument());

afterEach(() => vi.unstubAllGlobals());

describe("Notes", () => {
  it("saves a note with Enter and shows it", async () => {
    const page = setup();
    await page.click("Add Note");
    await page.user.type(editor(), "Called{Shift>}{Enter}{/Shift}customer{Enter}");
    await editorClosed();
    expect(await screen.findByText(/^Called\s+customer$/)).toBeVisible();
    expect(page.sent("createNote")).toEqual([
      { intent: "createNote", entityType: "order", entityId: "5", content: "Called\ncustomer", createdBy: "u1" },
    ]);
  });

  it("does not save a blank note, and forgets it on Escape", async () => {
    const page = setup();
    await page.click("Add Note");
    await page.user.type(editor(), "   {Enter}");
    expect(screen.getByRole("button", { name: "Save Note" })).toBeDisabled();
    await page.user.type(editor(), "Draft{Escape}");
    await page.click("Add Note");
    expect(editor()).toHaveValue("");
    expect(page.submissions).toHaveLength(0);
  });

  it("lets people change only their own notes, and nobody when read-only", () => {
    const initialNotes = [note("n1", "Mine"), note("n2", "Theirs", "u2", "Bob")];
    const page = setup({ initialNotes });
    expect(screen.getAllByRole("button", { name: "Delete note" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Edit" })).toHaveLength(1);
    page.unmount();
    setup({ initialNotes, readOnly: true });
    expect(screen.queryByRole("button", { name: /Edit|Delete/ })).not.toBeInTheDocument();
  });

  it("asks before deleting a note", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const page = setup({ initialNotes: [note("n1", "Mine")] });
    await page.click("Delete note");
    expect(page.submissions).toHaveLength(0);
    confirm.mockReturnValue(true);
    await page.click("Delete note");
    await waitFor(() => expect(screen.queryByText("Mine")).not.toBeInTheDocument());
    expect(page.sent("deleteNote")).toEqual([{ intent: "deleteNote", noteId: "n1" }]);
  });

  it("edits a note, and restores it on Escape", async () => {
    const page = setup({ initialNotes: [note("n1", "Mine")] });
    await page.click("Edit");
    await page.user.type(screen.getByRole("textbox"), " wrong{Escape}");
    expect(screen.getByText("Mine")).toBeVisible();
    await page.click("Edit");
    await page.user.type(screen.getByRole("textbox"), " now{Enter}");
    expect(await screen.findByText("Mine now", { ignore: "textarea" })).toBeVisible();
    expect(page.sent("updateNote")).toEqual([{ intent: "updateNote", noteId: "n1", content: "Mine now" }]);
  });

  it("keeps a note that could not be saved and says why", async () => {
    const page = setup({}, () => ({ error: "Could not save note" }));
    await page.click("Add Note");
    await page.user.type(editor(), "Long text{Enter}");
    expect(await screen.findByText("Could not save note")).toBeVisible();
    expect(editor()).toHaveValue("Long text");
  });

  it("shows a note however long it takes to save", async () => {
    const saving = deferred();
    const page = setup({}, () => saving.promise);
    await page.click("Add Note");
    await page.user.type(editor(), "Slow{Enter}");
    await waitFor(() => expect(page.sent("createNote")).toHaveLength(1));
    await act(async () => saving.resolve());
    await editorClosed();
    expect(await screen.findByText("Slow")).toBeVisible();
  });

  it("reads the list again only after a delete has landed", async () => {
    vi.stubGlobal("confirm", () => true);
    const deleting = deferred();
    const page = setup({ initialNotes: [note("n1", "Mine")] }, undefined, () => deleting.promise);
    await page.click("Delete note");
    await waitFor(() => expect(page.sent("deleteNote")).toHaveLength(1));
    expect(page.sent("getNotes")).toHaveLength(0);
    await act(async () => deleting.resolve());
    await waitFor(() => expect(screen.queryByText("Mine")).not.toBeInTheDocument());
  });

  it("keeps a correction that could not be saved and says why", async () => {
    const page = setup({ initialNotes: [note("n1", "Mine")] }, undefined, () => ({ error: "Note is locked" }));
    await page.click("Edit");
    await page.user.type(screen.getByRole("textbox"), " now{Enter}");
    expect(await screen.findByText("Note is locked")).toBeVisible();
    expect(screen.getByRole("textbox")).toHaveValue("Mine now");
  });
});
