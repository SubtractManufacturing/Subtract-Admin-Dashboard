import type { vendorFeedbackReasonEnum } from "~/lib/db/schema";

export type Reason = (typeof vendorFeedbackReasonEnum.enumValues)[number];
export const reasonLabels: Record<Reason, string> = {
  pay_too_low: "Pay too low",
  lead_time_too_short: "Lead time too short",
  too_busy: "Too busy right now",
  cannot_make: "Can't make it",
  drawing_or_file_problem: "Drawing or file problem",
  other: "Other",
};

type Message = {
  reasons: Reason[];
  comment: string | null;
  targetPay: string | null;
  targetLeadTime: number | null;
};

export type BoardFeedback = {
  notInterested: boolean;
  last: (Message & { createdAt: string }) | null;
};

export type FieldErrors = Partial<
  Record<
    "reasons" | "comment" | "targetPay" | "targetLeadTime" | "form",
    string
  >
>;

export type FeedbackResult =
  | { ok: true; notInterested: boolean }
  | { error: string }
  | { errors: FieldErrors };

export function parseFeedback(form: FormData, wasHidden: boolean) {
  const errors: FieldErrors = {};
  const reasons: Reason[] = [];
  for (const key of new Set(form.getAll("reasons"))) {
    if (typeof key === "string" && Object.hasOwn(reasonLabels, key))
      reasons.push(key as Reason);
    else errors.reasons = "Choose a listed reason.";
  }
  const notInterested = form.has("notInterested");
  const raw = form.get("comment") ?? "";
  // Forms submit line breaks as CRLF, but the field's limit counts one character.
  const text = typeof raw === "string" ? raw.replace(/\r\n/g, "\n") : null;
  const comment = text?.trim() || null;
  if (text === null || text.length > 2000 || text.includes("\0"))
    errors.comment = "Enter up to 2,000 characters.";
  else if (!comment && reasons.includes("other"))
    errors.comment = "Add a comment for Other.";
  if (!reasons.length && !comment && wasHidden === notInterested)
    errors.form = "Choose a reason, add a comment or change your interest.";

  const pay = reasons.includes("pay_too_low")
    ? String(form.get("targetPay") ?? "").trim()
    : "";
  const targetPay = pay.replace(/[$,]/g, "") || null;
  if (
    pay &&
    (!/^\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(pay) ||
      !(Number(targetPay) > 0 && Number(targetPay) <= 99999999.99))
  )
    errors.targetPay = "Enter a positive amount up to $99,999,999.99.";

  const days = reasons.includes("lead_time_too_short")
    ? String(form.get("targetLeadTime") ?? "").trim()
    : "";
  const targetLeadTime = days ? Number(days) : null;
  if (days && (!/^\d+$/.test(days) || !targetLeadTime || targetLeadTime > 365))
    errors.targetLeadTime = "Enter 1 to 365 whole business days.";

  if (Object.keys(errors).length) return { errors } as const;
  return {
    reasons,
    comment,
    notInterested,
    targetPay,
    targetLeadTime,
  } as const;
}

export function dollars(value: string) {
  return Number(value).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: Number.isInteger(Number(value)) ? 0 : 2,
  });
}

export function feedbackSummary(message: Message) {
  const { reasons, targetPay, targetLeadTime: days } = message;
  const targets = [
    targetPay && dollars(targetPay),
    days && days + (days === 1 ? " business day" : " business days"),
  ]
    .filter(Boolean)
    .join(" and ");
  return [
    ...reasons.map((key) => reasonLabels[key]),
    targets && targets + " would work",
  ]
    .filter(Boolean)
    .join(", ");
}

export function feedbackDate(date: string, year = false) {
  return new Date(date).toLocaleDateString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: year ? "numeric" : undefined,
  });
}
