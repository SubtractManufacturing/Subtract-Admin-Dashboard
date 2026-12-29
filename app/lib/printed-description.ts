/** Written into the description by the website RFQ import, for staff only. */
const STAFF_ONLY_LINE = /^\s*Target price:/i;

/**
 * What a document prints under a part: the first of these that says anything,
 * without the lines meant for staff. Never pass a line's own notes, which are
 * internal.
 */
export function printedDescription(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    const text = (candidate ?? "")
      .split(/\r?\n/)
      .filter((line) => !STAFF_ONLY_LINE.test(line))
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "";
}
