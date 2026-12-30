import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  addBusinessDays,
  businessDaysFrom,
  businessDaysUntil,
  countBusinessDays,
  endOfAppCalendarDay,
  formatLeadTimeBusinessDays,
  fromAppCalendarDate,
  getAppCalendarParts,
  isBusinessDay,
  leadTimeOptionToBusinessDays,
  parseAppCalendarDateString,
  parseAppInstant,
  startOfTodayInAppTz,
  toAppCalendarDate,
  toAppCalendarDateIsoString,
} from "./business-days";
import { formatDateForDisplay, formatDateRangeForDisplay, formatDateTimeForDisplay } from "./date-display";
import { resolveOrderDeliveryFromForm } from "./order-delivery";

const day = parseAppCalendarDateString;
const iso = toAppCalendarDateIsoString;

const machineZone = process.env.TZ;
afterEach(() => {
  vi.useRealTimers();
  if (machineZone === undefined) delete process.env.TZ;
  else process.env.TZ = machineZone;
});

describe("calendar days in New York", () => {
  it.each([
    ["winter", "2026-01-15", "2026-01-15T05:00:00.000Z"],
    ["summer", "2026-07-15", "2026-07-15T04:00:00.000Z"],
    ["the day clocks go forward", "2026-03-08", "2026-03-08T05:00:00.000Z"],
    ["the day after", "2026-03-09", "2026-03-09T04:00:00.000Z"],
    ["the day clocks go back", "2026-11-01", "2026-11-01T04:00:00.000Z"],
    ["the day after", "2026-11-02", "2026-11-02T05:00:00.000Z"],
    ["a leap day", "2028-02-29", "2028-02-29T05:00:00.000Z"],
  ])("%s starts at midnight ET", (_name, text, instant) => {
    expect(day(text).toISOString()).toBe(instant);
    expect(iso(instant)).toBe(text);
  });

  it.each([
    ["2026-06-15T03:59:59Z", "2026-06-14"],
    ["2026-06-15T04:00:00Z", "2026-06-15"],
    ["2026-01-01T04:59:59Z", "2025-12-31"],
    ["2026-01-01T05:00:00Z", "2026-01-01"],
    ["2026-06-14T22:00:00-07:00", "2026-06-15"],
  ])("%s belongs to %s", (instant, expected) => {
    expect(iso(instant)).toBe(expected);
    expect(iso(new Date(instant))).toBe(expected);
    expect(iso(new Date(instant).getTime())).toBe(expected);
  });

  it.each(["UTC", "America/Los_Angeles", "Asia/Tokyo", "Pacific/Kiritimati"])(
    "gives the same answers on a machine in %s",
    (zone) => {
      process.env.TZ = zone;
      expect(day("2026-03-09").toISOString()).toBe("2026-03-09T04:00:00.000Z");
      expect(iso("2026-06-15T03:00:00Z")).toBe("2026-06-14");
      expect(iso(addBusinessDays(day("2026-03-06"), 1))).toBe("2026-03-09");
      expect(isBusinessDay(day("2026-07-03"))).toBe(false);
      expect(isBusinessDay(day("2026-07-02"))).toBe(true);
      expect(formatDateForDisplay(day("2026-06-15"))).toBe("June 15, 2026 (ET)");
    },
  );

  it("round-trips dates from 2024 to 2030", () => {
    for (let i = 0; i < 6 * 365; i += 13) {
      const text = new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
      expect(iso(day(text))).toBe(text);
    }
    const [year, month, date] = [2027, 2, 28];
    expect(getAppCalendarParts(fromAppCalendarDate(year, month, date))).toEqual({ year, month, day: date });
  });

  it.each(["", "2026-6-1", "06/15/2026", "2026-06-15T00:00:00Z", "tomorrow"])("refuses %j as a form date", (text) => {
    expect(() => day(text)).toThrow(/invalid date/);
  });

  it.each(["2026-02-30", "2026-13-01", "2026-00-10", "2027-02-29"])("refuses the impossible date %s", (text) => {
    expect(() => day(text)).toThrow(/invalid date/);
  });

  it.each([
    ["2026-06-15", "2026-06-16T03:59:59.999Z"],
    ["2026-03-08", "2026-03-09T03:59:59.999Z"],
    ["2026-11-01", "2026-11-02T04:59:59.999Z"],
    ["2026-12-31", "2027-01-01T04:59:59.999Z"],
  ])("%s ends just before the next midnight ET", (text, instant) => {
    expect(endOfAppCalendarDay(day(text)).toISOString()).toBe(instant);
  });

  it("fails loudly on values that are not dates", () => {
    expect(() => toAppCalendarDate("nope")).toThrow(RangeError);
    expect(() => isBusinessDay(Number.NaN)).toThrow(RangeError);
    for (const value of [undefined, {}, true, new Date("x")]) expect(parseAppInstant(value)).toBeNull();
    expect(parseAppInstant(0)?.getTime()).toBe(0);
  });
});

it("ends a validity window on the right day when the clocks change in between", () => {
  // 11:30 pm on March 7 in New York; the clocks change on the 8th.
  expect(endOfAppCalendarDay("2026-03-08T04:30:00Z", 1).toISOString()).toBe("2026-03-09T03:59:59.999Z");
});

describe("working days", () => {
  // OPM federal holidays for 2026.
  it.each([
    "2026-01-01", "2026-01-19", "2026-02-16", "2026-05-25", "2026-06-19", "2026-07-03",
    "2026-09-07", "2026-10-12", "2026-11-11", "2026-11-26", "2026-12-25",
  ])("%s is a federal holiday", (text) => {
    expect(isBusinessDay(day(text))).toBe(false);
  });

  it.each([
    ["St. Patrick's Day", "2026-03-17"],
    ["Tax Day", "2026-04-15"],
    ["Administrative Professionals Day", "2026-04-22"],
    ["Halloween", "2025-10-31"],
  ])("%s is an ordinary working day", (_name, text) => {
    expect(isBusinessDay(day(text))).toBe(true);
  });

  it.each([
    ["the day after Thanksgiving", "2026-11-27"],
    ["Christmas Eve", "2026-12-24"],
    ["New Year's Eve", "2026-12-31"],
  ])("%s is a day off", (_name, text) => {
    expect(isBusinessDay(day(text))).toBe(false);
  });

  it.each([
    ["Fri", "2026-06-12", 0, "2026-06-12"],
    ["Fri to Mon", "2026-06-12", 1, "2026-06-15"],
    ["from a Saturday", "2026-06-13", 1, "2026-06-15"],
    ["a full week", "2026-06-08", 5, "2026-06-15"],
    ["over Memorial Day", "2026-05-22", 1, "2026-05-26"],
    ["over the clock change", "2026-03-06", 2, "2026-03-10"],
    ["over Labor Day", "2026-09-04", 3, "2026-09-10"],
  ])("%s: %s plus %i is %s", (_name, start, n, expected) => {
    expect(iso(addBusinessDays(day(start), n))).toBe(expected);
  });

  it("counts from the ET day an order was placed, whatever the hour", () => {
    // 11:30 pm Monday in New York is already Tuesday in UTC.
    expect(iso(addBusinessDays("2026-06-09T03:30:00Z", 1))).toBe("2026-06-09");
    expect(() => addBusinessDays("2026-06-09T03:30:00Z", -1)).toThrow();
  });

  it.each([
    ["same day", "2026-06-10", "2026-06-10", 0],
    ["next day", "2026-06-10", "2026-06-11", 1],
    ["over a weekend", "2026-06-12", "2026-06-15", 1],
    ["Saturday to Monday", "2026-06-13", "2026-06-15", 1],
    ["yesterday", "2026-06-11", "2026-06-10", -1],
    ["back over a weekend", "2026-06-15", "2026-06-12", -1],
    ["a week overdue", "2026-06-15", "2026-06-08", -5],
  ])("%s", (_name, from, to, expected) => {
    expect(businessDaysFrom(day(from), day(to))).toBe(expected);
  });

  it("counts both ends, and nothing when the range is reversed", () => {
    expect(countBusinessDays(day("2026-06-08"), day("2026-06-12"))).toBe(5);
    expect(countBusinessDays(day("2026-06-13"), day("2026-06-14"))).toBe(0);
    expect(countBusinessDays(day("2026-06-12"), day("2026-06-08"))).toBe(0);
  });

  it("lead time and delivery date agree in both directions", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1500 }),
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 23 }),
        (offset, lead, hour) => {
          const placed = new Date(Date.UTC(2025, 0, 1 + offset, hour, 30));
          const due = addBusinessDays(placed, lead);
          expect(businessDaysFrom(placed, due)).toBe(lead);
          if (lead > 0) expect(isBusinessDay(due)).toBe(true);
        },
      ),
      { numRuns: 15 },
    );
  });

  describe("until a delivery date", () => {
    beforeEach(() => vi.useFakeTimers());
    it.each([
      ["late evening in New York", "2026-06-11T03:30:00Z", "2026-06-10", 0],
      ["just after midnight in New York", "2026-06-11T04:01:00Z", "2026-06-10", -1],
      ["the Friday before", "2026-06-12T15:00:00Z", "2026-06-15", 1],
    ])("%s", (_name, now, target, expected) => {
      vi.setSystemTime(new Date(now));
      expect(businessDaysUntil(day(target))).toBe(expected);
      expect(iso(startOfTodayInAppTz())).toBe(iso(now));
    });
  });
});

describe("lead time text", () => {
  it.each([
    [1, undefined, "1 Business Day"],
    [5, 5, "5 Business Days"],
    [0, undefined, "0 Business Days"],
    [5, 7, "5–7 Business Days"],
  ])("%s-%s", (min, max, expected) => {
    expect(formatLeadTimeBusinessDays(min, max)).toBe(expected);
  });

  it("maps the calculator's choices, using the longest for anything unknown", () => {
    expect(leadTimeOptionToBusinessDays("3-5 Days")).toEqual({ min: 3, max: 5 });
    expect(leadTimeOptionToBusinessDays("5-7 Days")).toEqual({ min: 5, max: 7 });
    expect(leadTimeOptionToBusinessDays("whenever")).toEqual({ min: 7, max: 12 });
  });
});

describe("dates printed on documents", () => {
  it.each([
    ["2026-06-15", "2026-06-15", "June 15, 2026"],
    ["2026-06-15", "2026-06-17", "June 15–17, 2026"],
    ["2026-06-30", "2026-07-02", "June 30–July 2, 2026"],
    ["2026-12-30", "2027-01-05", "December 30, 2026–January 5, 2027"],
  ])("%s to %s", (start, end, expected) => {
    expect(formatDateRangeForDisplay(day(start), day(end), { includeTimeZoneLabel: false })).toBe(expected);
  });

  it("leaves missing dates out", () => {
    expect(formatDateForDisplay(null)).toBeNull();
    expect(formatDateRangeForDisplay(day("2026-06-15"), null)).toBeNull();
    expect(formatDateRangeForDisplay(undefined, day("2026-06-15"))).toBeNull();
    expect(formatDateTimeForDisplay(undefined)).toBeNull();
  });

  it("shows times in New York", () => {
    expect(formatDateTimeForDisplay(new Date("2026-06-15T18:05:00Z"))?.replace(/\u202f/g, " ")).toBe(
      "June 15, 2026 at 2:05 PM (ET)",
    );
  });
});

describe("the order form's delivery fields", () => {
  const resolve = (deliveryDateStr: string | null, leadTimeStr: string | null, placedAt = "2026-06-09T03:30:00Z") => {
    const result = resolveOrderDeliveryFromForm({ deliveryDateStr, leadTimeStr, placedAt });
    return result && [result.deliveryDate && iso(result.deliveryDate), result.leadTime];
  };

  it.each([
    // Placed Monday June 8 at 11:30 pm ET.
    ["a date", "2026-06-15", null, ["2026-06-15", 5]],
    ["a lead time", null, "5", ["2026-06-15", 5]],
    ["both: the date wins", "2026-06-10", "5", ["2026-06-10", 2]],
    ["the day it was placed", "2026-06-08", null, ["2026-06-08", 0]],
    ["a date before it was placed", "2026-06-05", null, ["2026-06-05", -1]],
    ["same-day lead time", null, "0", ["2026-06-08", 0]],
    ["a cleared date", "", null, [null, null]],
  ])("%s", (_name, date, lead, expected) => {
    expect(resolve(date, lead)).toEqual(expected);
  });

  it.each([null, "", "-3", "soon"])("ignores the lead time %j", (lead) => {
    expect(resolve(null, lead)).toBeUndefined();
  });

  it("refuses a date it cannot read", () => {
    expect(() => resolve("06/15/2026", null)).toThrow(/invalid date/);
  });
});
