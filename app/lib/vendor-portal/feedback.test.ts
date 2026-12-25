import { expect, it } from "vitest";
import { parseFeedback, feedbackSummary } from "./feedback";

function parse(values: Record<string, string | string[]>, hidden = false) {
  const form = new FormData();
  for (const [name, value] of Object.entries(values))
    for (const item of [value].flat()) form.append(name, item);
  return parseFeedback(form, hidden);
}

it("accepts either state change alone and rejects unchanged empty submissions", () => {
  expect(parse({ notInterested: "on" })).toMatchObject({
    notInterested: true,
    reasons: [],
  });
  expect(parse({}, true)).toMatchObject({ notInterested: false, reasons: [] });
  expect(parse({ comment: " " }).errors?.form).toBeTruthy();
  expect(parse({ notInterested: "on" }, true).errors?.form).toBeTruthy();
});

it("validates the reason list and comments", () => {
  expect(parse({ reasons: "toString" }).errors?.reasons).toBeTruthy();
  expect(
    parse({ reasons: "other", comment: "  " }).errors?.comment,
  ).toBeTruthy();
  expect(parse({ comment: "a".repeat(2000) }).errors).toBeUndefined();
  expect(parse({ comment: "a".repeat(2001) }).errors?.comment).toBeTruthy();
  expect(parse({ comment: " test " })).toMatchObject({
    comment: "test",
    reasons: [],
  });
});

it("counts a submitted line break as one character", () => {
  const typed = "a".repeat(1998) + "\r\nb";
  expect(parse({ comment: typed })).toMatchObject({
    comment: typed.replace("\r\n", "\n"),
  });
});

it("only accepts targets for their selected reasons", () => {
  const targets = { targetPay: "$1,250.50", targetLeadTime: "365" };
  expect(parse({ ...targets, reasons: "too_busy" })).toMatchObject({
    targetPay: null,
    targetLeadTime: null,
  });
  const result = parse({
    ...targets,
    reasons: ["pay_too_low", "lead_time_too_short", "pay_too_low"],
  });
  expect(result).toMatchObject({ targetPay: "1250.50", targetLeadTime: 365 });
  if (!result.errors)
    expect(feedbackSummary(result)).toBe(
      "Pay too low, Lead time too short, $1,250.50 and 365 business days would work",
    );
  expect(
    parse({ reasons: "lead_time_too_short", targetLeadTime: "1" }).errors,
  ).toBeUndefined();
});
it.each(["0", "-5", "1e2", "12,34", "1.005", "100000000", "$"])(
  "rejects pay %s",
  (targetPay) => {
    expect(
      parse({ reasons: "pay_too_low", targetPay }).errors?.targetPay,
    ).toBeTruthy();
  },
);
it.each(["0", "-1", "3.5", "366", "2e1"])(
  "rejects days %s",
  (targetLeadTime) => {
    expect(
      parse({ reasons: "lead_time_too_short", targetLeadTime }).errors
        ?.targetLeadTime,
    ).toBeTruthy();
  },
);
