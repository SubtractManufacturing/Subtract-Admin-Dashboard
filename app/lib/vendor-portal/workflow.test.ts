import { expect, it } from "vitest";
import { deadlineLabel } from "./deadlines";
import { groupOrderAttachments } from "./documents";

it("flags the next three calendar days across a daylight saving change", () => {
  const label = (date: string) => deadlineLabel(date, "2026-03-07");
  expect(label("2026-03-06")).toBe("Overdue");
  expect(label("2026-03-07")).toBe("Due today");
  expect(label("2026-03-08")).toBe("Due tomorrow");
  expect(label("2026-03-10")).toBe("Due in 3 days");
  expect(label("2026-03-11")).toBeUndefined();
});

it("groups vendor evidence once by stage, preserving unrelated attachments", () => {
  const files = [
    { vendorTags: ["Material cert", "Inspection report"] },
    { vendorTags: ["Photo", "Final part photo"] },
    {},
    { vendorTags: ["Setup photo"] },
    { vendorTags: ["Completed parts"] },
  ];
  expect(groupOrderAttachments(files)).toEqual([
    { label: "Setup photos", files: [files[3]] },
    { label: "Completed parts", files: [files[4]] },
    { label: "Final part photos", files: [files[1]] },
    { label: "Inspection & certificates", files: [files[0]] },
    { label: "Other attachments", files: [files[2]] },
  ]);
  expect(groupOrderAttachments([files[2]])[0].label).toBe("");
});
