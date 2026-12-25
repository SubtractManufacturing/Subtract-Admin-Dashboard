import "~/test/unlocked-stage";
import { afterAll, describe, expect, it } from "vitest";

import { linkAttachmentToOrder } from "~/lib/attachments";
import { createCadVersion } from "~/lib/cadVersions";
import { db } from "~/lib/db";
import { partDrawings } from "~/lib/db/schema";
import { uploadFile } from "~/lib/s3.server";
import { mockServices } from "~/test/mocks/server";
import { createOrdersFixture } from "~/test/orders-fixture";
import {
  assertOrderEligibleForJobBoard,
  assertOrderEligibleForJobBoardPost,
  loadJobBoardOrderInput,
} from "./order-data.server";

const fixture = createOrdersFixture("board");
mockServices();
afterAll(() => fixture.cleanup());

describe("what the job board post is built from", () => {
  it("uses the current CAD revision, live parts only, and no signed or external thumbnails", async () => {
    const user = await fixture.user();
    const revised = await fixture.part({ material: "6061", thumbnailUrl: "parts/r/thumb.png", partFileUrl: "parts/r/old.step" });
    const plain = await fixture.part({ thumbnailUrl: "https://cdn.example/t.png", partFileUrl: "parts/p/source/plain.step" });
    const bare = await fixture.part();
    const cad = (name: string) => ({ s3Key: `parts/r/${name}`, fileName: name, fileSize: 1, contentType: "x" });
    await createCadVersion("part", revised.id, cad("v1.step"), user.id, user.email);
    await createCadVersion("part", revised.id, cad("v2.step"), user.id, user.email);
    const drawing = await fixture.attachment({ fileName: "side.pdf" });
    await db.insert(partDrawings).values({ partId: revised.id, attachmentId: drawing.id });

    const order = await fixture.order({ ndaRequired: true, vendorPay: "700.00", leadTime: 5, notes: "careful" });
    const attachment = await fixture.attachment({ fileName: "spec.pdf" });
    await linkAttachmentToOrder(order.id, attachment.id);
    await fixture.line(order.id, { partId: revised.id, quantity: 3 });
    await fixture.line(order.id, { partId: plain.id });
    await fixture.line(order.id, { partId: bare.id });
    await fixture.line(order.id, { name: "Service, no part" });
    await fixture.line(order.id, { partId: bare.id, isArchived: true, archivedAt: new Date(), hardDeleteAt: new Date() });

    const input = await loadJobBoardOrderInput(order.id);
    expect(input).toMatchObject({
      orderNumber: order.orderNumber,
      ndaRequired: true,
      shopPay: "700.00",
      leadTime: 5,
      generalNotes: "careful",
      attachments: [{ attachmentId: attachment.id, fileName: "spec.pdf" }],
    });
    expect(input).not.toHaveProperty("totalPrice");
    const byId = new Map(input!.parts.map((p) => [p.partId, p]));
    expect(input!.parts).toHaveLength(3);
    expect(byId.get(revised.id)).toMatchObject({
      quantity: 3,
      material: "6061",
      thumbnailS3Key: "parts/r/thumb.png",
      currentCad: { s3Key: "parts/r/v2.step", fileName: "v2.step" },
      drawings: [{ attachmentId: drawing.id, fileName: "side.pdf" }],
    });
    expect(byId.get(plain.id)).toMatchObject({
      thumbnailS3Key: null,
      currentCad: { s3Key: "parts/p/source/plain.step", fileName: "plain.step" },
    });
    expect(byId.get(bare.id)).toMatchObject({ currentCad: null, drawings: [], approxSize: null });
    expect(await loadJobBoardOrderInput(2_000_000_000)).toBeNull();
  });

  it("reads a part's size from its stored mesh", async () => {
    // One 25.4 x 50.8 x 76.2 mm tetrahedron.
    const vertices = [[0, 0, 0], [25.4, 0, 0], [0, 50.8, 0], [0, 0, 76.2]];
    const stl = `solid t\n${vertices.map((v) => `vertex ${v.join(" ")}`).join("\n")}\nendsolid`;
    const key = `parts/${fixture.next()}/mesh/t.stl`;
    await uploadFile({ key, buffer: Buffer.from(stl), contentType: "model/stl", fileName: "t.stl" });
    const part = await fixture.part({ partMeshUrl: key });
    const order = await fixture.order();
    await fixture.line(order.id, { partId: part.id });
    expect((await loadJobBoardOrderInput(order.id))!.parts[0].approxSize).toBe('1.00" × 2.00" × 3.00"');
  });

  it("allows a post only for a pending order without a vendor and with a delivery date", async () => {
    const vendor = await fixture.vendor();
    const ready = await fixture.order({ deliveryDate: new Date("2026-06-15T04:00:00Z") });
    const undated = await fixture.order();
    const taken = await fixture.order({ vendorAccountId: vendor.id });
    const running = await fixture.order({ status: "In_Production" });
    const verdict = async (check: typeof assertOrderEligibleForJobBoardPost, id: number) => {
      const result = await check(id);
      return result.ok ? "ok" : result.error;
    };
    expect(await verdict(assertOrderEligibleForJobBoardPost, ready.id)).toBe("ok");
    expect(await verdict(assertOrderEligibleForJobBoardPost, undated.id)).toMatch(/Set a delivery date/);
    expect(await verdict(assertOrderEligibleForJobBoard as typeof assertOrderEligibleForJobBoardPost, undated.id)).toBe("ok");
    expect(await verdict(assertOrderEligibleForJobBoardPost, taken.id)).toBe("Order already has a vendor assigned");
    expect(await verdict(assertOrderEligibleForJobBoardPost, running.id)).toBe("Order is not Pending");
    expect(await verdict(assertOrderEligibleForJobBoardPost, 2_000_000_000)).toBe("Order not found");
  });
});
