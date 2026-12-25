/**
 * Who may use the app at each cutover stage. Every route mocks this gate, so
 * this is the only place its answers are checked against the real stage row.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "../db";
import { cutoverState } from "../db/schema";
import { isUnlocked, requireTraffic, requireUnlocked, trafficOpen } from "./gate.server";
import { recordShadowStage } from "./stage.server";

type Stage = typeof cutoverState.$inferSelect;
let before: Stage;
beforeAll(async () => {
  await recordShadowStage();
  [before] = await db.select().from(cutoverState).where(eq(cutoverState.id, 1));
});
afterAll(async () => {
  await db.delete(cutoverState);
  await db.insert(cutoverState).values(before);
});

async function stageIs(stage: Stage["stage"] | null, maintenanceGate = false) {
  await db.delete(cutoverState);
  if (stage) await db.insert(cutoverState).values({ stage, maintenanceGate });
}
const refusal = (call: Promise<void>) => call.then(() => null, (thrown: unknown) => thrown as Response);

describe("the cutover gate", () => {
  it.each([
    ["shadow", false, { traffic: false, unlocked: false }],
    ["switch", false, { traffic: true, unlocked: false }],
    ["unlocked", false, { traffic: true, unlocked: true }],
    ["switch", true, { traffic: false, unlocked: false }],
    ["unlocked", true, { traffic: false, unlocked: false }],
    [null, false, { traffic: false, unlocked: false }],
  ] as const)("in stage %s with maintenance %s", async (stage, maintenance, open) => {
    await stageIs(stage, maintenance);
    expect({ traffic: await trafficOpen(), unlocked: await isUnlocked() }).toEqual(open);
    expect((await refusal(requireTraffic()))?.status ?? 200).toBe(open.traffic ? 200 : 503);
    expect((await refusal(requireUnlocked()))?.status ?? 200).toBe(open.unlocked ? 200 : 409);
  });

  it("asks browsers to come back, and never to cache the maintenance page", async () => {
    await stageIs("shadow");
    const response = await refusal(requireTraffic());
    expect(response?.headers.get("Retry-After")).toBe("60");
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
  });
});
