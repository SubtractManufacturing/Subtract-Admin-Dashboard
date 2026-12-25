// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EventLog } from "~/lib/events";
import { renderInApp } from "~/test/components-harness";
import { EventTimeline } from "./EventTimeline";

const NOW = new Date("2026-03-15T12:00:00Z");
const minutes = (n: number) => new Date(NOW.getTime() - n * 60_000);
const event = (id: string, changes: Partial<EventLog> = {}) =>
  ({
    id, entityType: "customer", entityId: "1", eventType: "called", eventCategory: "communication", title: `Event ${id}`,
    description: null, metadata: null, userEmail: "ann@subtract.test", isDismissed: false, createdAt: minutes(5), ...changes,
  }) as unknown as EventLog;

function setup(initialEvents: EventLog[], entityName?: string) {
  const app = renderInApp(<EventTimeline entityType="customer" entityId="1" entityName={entityName} initialEvents={initialEvents} />);
  const titles = () => screen.queryAllByText(/^Event [a-f]$/).map((e) => e.textContent);
  return { ...app, titles };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("EventTimeline", () => {
  it.each([
    [0, "Just now"],
    [1, "1 minute ago"],
    [59, "59 minutes ago"],
    [60, "1 hour ago"],
    [23 * 60 + 59, "23 hours ago"],
    [24 * 60, "1 day ago"],
    [7 * 24 * 60, "1 week ago"],
    [29 * 24 * 60, "4 weeks ago"],
    [30 * 24 * 60, "Feb 13"],
    [365 * 24 * 60, "Mar 15, 2025"],
  ])("tells that something %d minutes old happened %s", (age, text) => {
    setup([event("a", { createdAt: minutes(age) })]);
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.getByText("ann")).toBeVisible();
  });

  it("shows five events, then all, and never dismissed ones", async () => {
    const page = setup(["a", "b", "c", "d", "e", "f"].map((id) => event(id)).concat(event("gone", { isDismissed: true })));
    expect(page.titles()).toHaveLength(5);
    await page.user.click(screen.getByRole("button", { name: "View all 6 events →" }));
    expect(page.titles()).toHaveLength(6);
    await page.user.click(screen.getByRole("button", { name: "Show less ←" }));
    expect(page.titles()).toHaveLength(5);
  });

  it("dismisses one event at once and tells the server", async () => {
    const page = setup([event("a"), event("b")]);
    await page.user.click(screen.getAllByRole("button", { name: "Dismiss event" })[1]);
    expect(page.titles()).toEqual(["Event a"]);
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0]).toMatchObject({ path: "/events", fields: { intent: "dismiss", eventId: "b" } });
  });

  it("links to the full log of this record, by name when it has one", () => {
    const page = setup([], "Smith & Co");
    expect(screen.getByText("No events recorded yet.")).toBeVisible();
    expect(screen.getByRole("link", { name: "View All" }).getAttribute("href")).toMatch(/^\/events\?search=Smith%20%26%20Co&entityType=customer/);
    page.unmount();
    setup([event("a")]);
    expect(screen.getByRole("link", { name: "View All" }).getAttribute("href")).toMatch(/^\/events\?search=1&/);
  });

  it("shows an event's details and closes them with Escape", async () => {
    const page = setup([event("a", { metadata: { old_status: "Sent" }, description: "Called back" })]);
    await page.user.click(screen.getByRole("button", { name: "View event details" }));
    const details = within(screen.getByRole("dialog", { name: "Event Details" }));
    expect(details.getByText("Called back")).toBeVisible();
    expect(details.getByText("Old Status")).toBeVisible();
    expect(details.getByText("Sent")).toBeVisible();
    expect(details.queryByRole("button", { name: /Restore/ })).not.toBeInTheDocument();
    await page.user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  const restore = async (archived: EventLog) => {
    const page = setup([archived]);
    await page.user.click(screen.getByRole("button", { name: "View event details" }));
    await page.user.click(screen.getByRole("button", { name: /Restore/ }));
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    return page.submissions[0];
  };

  it("restores an archived quote and opens it", async () => {
    const { path, fields } = await restore(event("a", { eventType: "quote_archived", entityType: "quote", entityId: "7" }));
    expect(path).toBe("/quotes/7");
    expect(fields).toEqual({ intent: "restoreQuote", quoteId: "7" });
    expect(await screen.findByText("Navigated to /quotes/7")).toBeVisible();
  });

  it.fails("BUG: restoring an archived order posts to its internal id, where no order is found", async () => {
    // Order pages are found by order number (order-detail/action.server.ts); the event's entityId is the row id.
    const { path } = await restore(
      event("a", { eventType: "order_archived", entityType: "order", entityId: "5", metadata: { orderNumber: "O-105" } }),
    );
    expect(path).toBe("/orders/O-105");
  });
});
