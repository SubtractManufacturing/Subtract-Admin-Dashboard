/**
 * The real business-day rules, remembering answers per instant. Every render of
 * a calendar asks about its 42 days many times and each answer costs
 * milliseconds, so without this a calendar test takes tens of seconds.
 * Use: `vi.mock("~/lib/business-days", () => import("~/test/components-business-days"))`.
 */
import { vi } from "vitest";

type BusinessDays = typeof import("~/lib/business-days");
const real = await vi.importActual<BusinessDays>("~/lib/business-days");

function remember<R>(rule: (instant: string | number | Date) => R) {
  const answers = new Map<string | number, R>();
  return (instant: string | number | Date): R => {
    const key = instant instanceof Date ? instant.getTime() : instant;
    if (!answers.has(key)) answers.set(key, rule(instant));
    return answers.get(key)!;
  };
}

export const {
  APP_TIMEZONE,
  addBusinessDays,
  businessDaysFrom,
  countBusinessDays,
  formatLeadTimeBusinessDays,
  startOfTodayInAppTz,
} = real;
export const isBusinessDay = remember(real.isBusinessDay);
export const toAppCalendarDate = remember(real.toAppCalendarDate);
export const getAppCalendarParts = remember(real.getAppCalendarParts);
