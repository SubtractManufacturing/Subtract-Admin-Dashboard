// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import BusinessDayCalendar from "./BusinessDayCalendar";

vi.mock("~/lib/business-days", () => import("~/test/components-business-days"));
// Role queries over a month of day buttons are slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

// 1 July 2026, 23:30 in New York and already the 2nd elsewhere.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-02T03:30:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
const day = (name: RegExp) => screen.getByRole("button", { name });

describe("BusinessDayCalendar", () => {
  it.each(["America/Los_Angeles", "Asia/Tokyo"])("gives midnight Eastern Time of the clicked day to a user in %s", async (zone) => {
    vi.stubEnv("TZ", zone);
    const onChange = vi.fn();
    render(<BusinessDayCalendar mode="single" onChange={onChange} />);
    expect(day(/July 1st, 2026/)).toBeEnabled();
    await userEvent.click(day(/July 9th, 2026/));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(new Date("2026-07-09T04:00:00Z"));
  });

  it("offers no weekend, holiday or past day", () => {
    render(<BusinessDayCalendar mode="single" minDate={new Date("2026-07-02T16:00:00Z")} />);
    expect(day(/July 1st, 2026/)).toBeDisabled();
    expect(day(/July 2nd, 2026/)).toBeEnabled();
    expect(day(/July 3rd, 2026/)).toBeDisabled(); // Independence Day falls on a Saturday
    expect(day(/July 5th, 2026/)).toBeDisabled();
    expect(day(/July 6th, 2026/)).toBeEnabled();
  });

  it("picks days with the keyboard", async () => {
    const onRangeChange = vi.fn();
    render(<BusinessDayCalendar mode="range" rangeBehavior="alternatingClicks" range={{ from: null, to: null }} onRangeChange={onRangeChange} />);
    day(/July 8th, 2026/).focus();
    await userEvent.keyboard("{Enter}");
    const picked = new Date("2026-07-08T04:00:00Z");
    expect(onRangeChange).toHaveBeenCalledExactlyOnceWith({ from: picked, to: picked });
  });
});
