// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Part } from "~/lib/db/schema";
import { fieldUnder } from "~/test/components-harness";
import PartsModal from "./PartsModal";

const part = (id: string, partName: string, thumbnailUrl: string | null = null) =>
  ({ id, partName, material: "6061", tolerance: "±0.01", finishing: null, notes: "Deburr", thumbnailUrl }) as Part;
const bracket = part("p1", "Bracket", "/thumb/bracket.png");
const pin = part("p2", "Pin");

/** Keeps the dialog mounted while closed, as the customer page does. */
function setup(start: Part | "new" = "new") {
  const saved = vi.fn();
  function Page() {
    const [target, setTarget] = useState<Part | "new">(start);
    const [open, setOpen] = useState(true);
    const show = (next: Part | "new") => () => { setTarget(next); setOpen(true); };
    return (
      <>
        <button onClick={show("new")}>New part</button>
        <button onClick={show(bracket)}>Edit bracket</button>
        <button onClick={show(pin)}>Edit pin</button>
        <PartsModal
          isOpen={open}
          onClose={() => setOpen(false)}
          onSubmit={saved}
          part={target === "new" ? null : target}
          mode={target === "new" ? "create" : "edit"}
        />
      </>
    );
  }
  render(<Page />);
  const user = userEvent.setup();
  return {
    user,
    saved,
    click: (name: string) => user.click(screen.getByRole("button", { name })),
    model: (name: string) => fireEvent.change(screen.getByLabelText("3D Model File"), { target: { files: [new File(["x"], name)] } }),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("PartsModal", () => {
  it("names a new part after its file unless it already has a name", async () => {
    const page = setup();
    page.model("housing.v2.step");
    expect(fieldUnder("Part Name")).toHaveValue("housing.v2");
    page.model("other.step");
    expect(fieldUnder("Part Name")).toHaveValue("housing.v2");
    await page.user.type(fieldUnder("Tolerance"), "0.005");
    await page.click("Add Part");
    expect(page.saved).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ partName: "housing.v2", tolerance: "±0.005", deleteThumbnail: false, modelFile: expect.objectContaining({ name: "other.step" }) }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("starts an edit from the saved part", async () => {
    const page = setup(bracket);
    expect(fieldUnder("Part Name")).toHaveValue("Bracket");
    expect(screen.getByRole("img", { name: "Part thumbnail" })).toHaveAttribute("src", "/thumb/bracket.png");
    await page.user.type(fieldUnder("Notes"), "{Shift>}{Enter}{/Shift}Anodize{Enter}");
    expect(page.saved).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ partName: "Bracket", notes: "Deburr\nAnodize", modelFile: undefined, thumbnailFile: undefined, deleteThumbnail: false }),
    );
  });

  it("deletes the saved picture only when it was removed", async () => {
    const page = setup(bracket);
    await page.user.click(screen.getByRole("img", { name: "Part thumbnail" }).parentElement!.querySelector("button")!);
    await page.click("Update Part");
    expect(page.saved).toHaveBeenCalledWith(expect.objectContaining({ deleteThumbnail: true }));
  });

  it("refuses a dropped file that is no 3D model and a thumbnail that is no picture", () => {
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    const page = setup();
    const drop = (name: string) =>
      fireEvent.drop(screen.getByLabelText("3D Model File").parentElement!, { dataTransfer: { files: [new File(["x"], name)] } });
    drop("notes.docx");
    expect(alert).toHaveBeenCalledOnce();
    expect(screen.queryByText("notes.docx")).not.toBeInTheDocument();
    drop("plate.STEP");
    expect(screen.getByText("plate.STEP")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Thumbnail Image (Optional)"), { target: { files: [new File(["x"], "a.txt", { type: "text/plain" })] } });
    expect(alert).toHaveBeenCalledTimes(2);
    expect(page.saved).not.toHaveBeenCalled();
  });

  it.fails("BUG: a file chosen for one part and cancelled is uploaded to the next part that is edited", async () => {
    const page = setup(bracket);
    page.model("bracket-v2.step");
    await page.click("Cancel");
    await page.click("Edit pin");
    await page.click("Update Part");
    expect(page.saved).toHaveBeenCalledWith(expect.objectContaining({ partName: "Pin", modelFile: undefined }));
  });

  it.fails("BUG: a part without a picture is shown with the picture of the part edited before", async () => {
    const page = setup(bracket);
    await page.click("Cancel");
    await page.click("Edit pin");
    expect(screen.queryByRole("img", { name: "Part thumbnail" })).not.toBeInTheDocument();
  });

  it.fails("BUG: a second new part starts with the first one's values and file", async () => {
    const page = setup();
    page.model("first.step");
    await page.click("Add Part");
    await page.click("New part");
    expect(fieldUnder("Part Name")).toHaveValue("");
    expect(screen.queryByText("first.step")).not.toBeInTheDocument();
  });

  it.fails("BUG: Enter on the Cancel button saves the part", async () => {
    const page = setup(bracket);
    screen.getByRole("button", { name: "Cancel" }).focus();
    await page.user.keyboard("{Enter}");
    expect(page.saved).not.toHaveBeenCalled();
  });

  it.fails("BUG: passing through the tolerance field with Tab saves a bare ± as tolerance", async () => {
    const page = setup();
    await page.user.type(fieldUnder("Part Name"), "Pin");
    await page.user.tab();
    await page.user.tab();
    await page.user.tab();
    await page.click("Add Part");
    expect(page.saved).toHaveBeenCalledWith(expect.objectContaining({ tolerance: "" }));
  });

  it.fails("BUG: a part can be created without a name although the field is marked as required", async () => {
    const page = setup();
    await page.click("Add Part");
    expect(page.saved).not.toHaveBeenCalled();
  });
});
