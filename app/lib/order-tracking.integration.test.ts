import { afterAll, describe, expect, it } from "vitest";

import {
  addTrackingNumbers,
  applyTrackingChanges,
  deleteTrackingNumbers,
  getTrackingNumbersByOrderId,
  updateTrackingNumbers,
  willHaveTrackingNumbersAfterChanges,
} from "./order-tracking";
import { createOrdersFixture } from "~/test/orders-fixture";

const fixture = createOrdersFixture("trk");
afterAll(() => fixture.cleanup());

const numbers = async (orderId: number) =>
  (await getTrackingNumbersByOrderId(orderId)).map((row) => row.trackingNumber).sort();

describe("tracking numbers against real tables", () => {
  it("saves a pasted list once per number and logs what was stored", async () => {
    const order = await fixture.order();
    await addTrackingNumbers(order.id, [
      { trackingNumber: " 1Z1 ", carrier: "UPS" },
      { trackingNumber: "1Z1" },
      { trackingNumber: "  " },
      { trackingNumber: "J1", carrier: "OTHER", carrierDetails: { name: "Joe" } },
    ]);
    expect(await numbers(order.id)).toEqual(["1Z1", "J1"]);
    expect(await fixture.events("order", order.id)).toEqual([
      expect.objectContaining({ eventType: "tracking_numbers_added", description: "Added 2 tracking numbers" }),
    ]);
    expect(await addTrackingNumbers(order.id, [{ trackingNumber: " " }])).toEqual([]);
  });

  it("adds none of a batch when one number is already on the order", async () => {
    const order = await fixture.order();
    await addTrackingNumbers(order.id, [{ trackingNumber: "A" }]);
    await expect(addTrackingNumbers(order.id, [{ trackingNumber: "B" }, { trackingNumber: "A" }])).rejects.toThrow(
      "Tracking number already exists on this order: A",
    );
    expect(await numbers(order.id)).toEqual(["A"]);
  });

  it("allows the same number on two orders shipped in one box", async () => {
    const [a, b] = [await fixture.order(), await fixture.order()];
    await addTrackingNumbers(a.id, [{ trackingNumber: "SHARED" }]);
    await addTrackingNumbers(b.id, [{ trackingNumber: "SHARED" }]);
    expect(await numbers(b.id)).toEqual(["SHARED"]);
  });

  it("deletes nothing when any id belongs to another order", async () => {
    const [a, b] = [await fixture.order(), await fixture.order()];
    const [mine] = await addTrackingNumbers(a.id, [{ trackingNumber: "M" }]);
    const [theirs] = await addTrackingNumbers(b.id, [{ trackingNumber: "T" }]);
    await expect(deleteTrackingNumbers(a.id, [mine.id, theirs.id])).rejects.toThrow(/do not belong/);
    expect([await numbers(a.id), await numbers(b.id)]).toEqual([["M"], ["T"]]);

    await deleteTrackingNumbers(a.id, [mine.id, mine.id]);
    expect(await numbers(a.id)).toEqual([]);
    expect((await fixture.events("order", a.id)).at(-1)).toMatchObject({
      eventType: "tracking_numbers_deleted",
      description: "Deleted tracking number M",
    });
  });

  it("logs old and new values only for rows that changed", async () => {
    const order = await fixture.order();
    const [one, two] = await addTrackingNumbers(order.id, [
      { trackingNumber: "1", carrier: "UPS" },
      { trackingNumber: "2", carrier: "OTHER", carrierDetails: { name: "Joe" } },
    ]);
    const updated = await updateTrackingNumbers(order.id, [
      { id: one.id, trackingNumber: "1", carrier: "UPS" },
      { id: two.id, trackingNumber: "22", carrier: "FEDEX" },
    ]);
    expect(updated.map((row) => row.id)).toEqual([two.id]);
    expect((await fixture.events("order", order.id)).at(-1)?.metadata).toEqual({
      updates: [
        {
          id: two.id,
          previous: { trackingNumber: "2", carrier: "OTHER", carrierDetails: { name: "Joe" } },
          next: { trackingNumber: "22", carrier: "FEDEX", carrierDetails: null },
        },
      ],
    });
  });

  it("rejects an edit that would leave two equal numbers, or names a row twice", async () => {
    const order = await fixture.order();
    const [one, two, three] = await addTrackingNumbers(order.id, [
      { trackingNumber: "1" },
      { trackingNumber: "2" },
      { trackingNumber: "3" },
    ]);
    await expect(
      updateTrackingNumbers(order.id, [
        { id: one.id, trackingNumber: "X" },
        { id: two.id, trackingNumber: "X" },
      ]),
    ).rejects.toThrow(/already exists/);
    await expect(updateTrackingNumbers(order.id, [{ id: one.id, trackingNumber: "3" }])).rejects.toThrow(
      /already exists/,
    );
    await expect(
      updateTrackingNumbers(order.id, [
        { id: three.id, trackingNumber: "a" },
        { id: three.id, trackingNumber: "b" },
      ]),
    ).rejects.toThrow(/Duplicate tracking number ids/);
    expect(await numbers(order.id)).toEqual(["1", "2", "3"]);
  });

  it("swaps two tracking numbers", async () => {
    const order = await fixture.order();
    const [one, two] = await addTrackingNumbers(order.id, [{ trackingNumber: "1" }, { trackingNumber: "2" }]);
    const swap = updateTrackingNumbers(order.id, [
      { id: one.id, trackingNumber: "2" },
      { id: two.id, trackingNumber: "1" },
    ]);
    await expect(swap.then(() => "saved")).resolves.toBe("saved");
    const rows = await getTrackingNumbersByOrderId(order.id);
    expect(rows.find((row) => row.id === one.id)?.trackingNumber).toBe("2");
    expect(rows.find((row) => row.id === two.id)?.trackingNumber).toBe("1");
  });

  it("saves deletes, edits and additions together", async () => {
    const order = await fixture.order();
    const [one, two] = await addTrackingNumbers(order.id, [{ trackingNumber: "1" }, { trackingNumber: "2" }]);
    // The deleted number may come back, and an edited one may hand its number on.
    await applyTrackingChanges(order.id, {
      deletedIds: [one.id],
      updated: [{ id: two.id, trackingNumber: "3" }],
      added: [{ trackingNumber: "1" }, { trackingNumber: "2" }],
    });
    expect(await numbers(order.id)).toEqual(["1", "2", "3"]);
  });

  it("saves nothing when one change is refused, so the same dialog can be corrected and saved", async () => {
    const order = await fixture.order();
    const [one, two, three] = await addTrackingNumbers(order.id, [
      { trackingNumber: "1" },
      { trackingNumber: "2" },
      { trackingNumber: "3" },
    ]);
    const logged = (await fixture.events("order", order.id)).length;
    const changes = { deletedIds: [one.id], updated: [{ id: two.id, trackingNumber: "22" }] };

    await expect(
      applyTrackingChanges(order.id, { ...changes, added: [{ trackingNumber: three.trackingNumber }] }),
    ).rejects.toThrow("Tracking number already exists on this order: 3");
    expect(await numbers(order.id)).toEqual(["1", "2", "3"]);
    expect(await fixture.events("order", order.id)).toHaveLength(logged);

    await applyTrackingChanges(order.id, { ...changes, added: [{ trackingNumber: "4" }] });
    expect(await numbers(order.id)).toEqual(["22", "3", "4"]);
  });

  it("knows whether a shipped order would lose its last tracking number", async () => {
    const order = await fixture.order();
    const [one, two] = await addTrackingNumbers(order.id, [{ trackingNumber: "1" }, { trackingNumber: "2" }]);
    const after = (removed: number[], updates: Array<{ id: number; trackingNumber: string }>, added: string[]) =>
      willHaveTrackingNumbersAfterChanges(order.id, removed, updates, added.map((trackingNumber) => ({ trackingNumber })));
    expect(await after([one.id], [], [])).toBe(true);
    expect(await after([one.id, two.id], [], [])).toBe(false);
    expect(await after([one.id, two.id], [], [" "])).toBe(false);
    expect(await after([one.id], [{ id: two.id, trackingNumber: " " }], [])).toBe(false);
    expect(await after([one.id, two.id], [], ["new"])).toBe(true);
  });
});
