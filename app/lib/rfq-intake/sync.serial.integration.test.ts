import "~/test/unlocked-stage";
/**
 * The "Sync" button on the quotes page. The cooldown and the shared result live
 * in one developer_settings row, so several web servers behave as one.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { developerSettings } from "~/lib/db/schema";
import { RFQ_INTAKE_SETTINGS } from "~/lib/developerSettings";
import { clearEnvCache } from "~/lib/env.server";
import { QUEUES, type RfqImportPayload } from "~/lib/queue/types";
import { mockServices } from "~/test/mocks/server";
import { useQueue as testQueue } from "~/test/queue-harness";
import { rfqSubmissions } from "~/test/rfq-fixtures";
import { getIntakeS3Config } from "./intake-s3.server";
import { syncRfqIntake } from "./sync.server";

vi.hoisted(() => {
  process.env.RFQ_INTAKE_ENABLED = "true";
});

const services = mockServices();
const rfq = rfqSubmissions();
const queue = testQueue(QUEUES.RFQ_IMPORT);
const stateRow = eq(developerSettings.key, RFQ_INTAKE_SETTINGS.SYNC_STATE);
let saved: Array<typeof developerSettings.$inferSelect> = [];

async function setState(value: unknown, ageMs: number) {
  await db.delete(developerSettings).where(stateRow);
  await db.insert(developerSettings).values({
    key: RFQ_INTAKE_SETTINGS.SYNC_STATE,
    value: JSON.stringify(value),
    updatedAt: new Date(Date.now() - ageMs),
  });
}
const queuedKeys = async () =>
  (await queue.jobs<RfqImportPayload>(QUEUES.RFQ_IMPORT)).map((job) => job.data.receiptKey);

beforeAll(async () => {
  saved = await db.select().from(developerSettings).where(stateRow);
});
beforeEach(async () => {
  await queue.clear();
  await db.delete(developerSettings).where(stateRow);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(async () => {
  await db.delete(developerSettings).where(stateRow);
  if (saved.length > 0) await db.insert(developerSettings).values(saved);
});

describe("syncing the drop box", () => {
  it("queues waiting requests, then answers from the last scan during the cooldown", async () => {
    const submission = await rfq.upload();
    const first = await syncRfqIntake();
    expect(first.cooldown).toBe(false);
    expect(first.newImports).toBeGreaterThanOrEqual(1);
    expect(await queuedKeys()).toContain(submission.receiptKey);

    const late = await rfq.upload();
    expect(await syncRfqIntake()).toEqual({ newImports: first.newImports, cooldown: true });
    expect(await queuedKeys()).not.toContain(late.receiptKey);
  });

  it("scans once for people who click together, and gives them the same answer", async () => {
    await rfq.upload();
    const [a, b] = await Promise.all([syncRfqIntake(), syncRfqIntake()]);
    expect([a.cooldown, b.cooldown].sort()).toEqual([false, true]);
    expect(a.newImports).toBe(b.newImports);
  });

  it("scans again once 30 seconds have passed", async () => {
    await setState({ claimId: randomUUID(), status: "completed", newImports: 4 }, 31_000);
    expect((await syncRfqIntake()).cooldown).toBe(false);
  });

  it("reports a storage failure to everyone until the cooldown ends", async () => {
    const { endpoint, bucket } = getIntakeS3Config();
    for (const path of ["", "/"]) {
      services.use(http.get(`${endpoint}/${bucket}${path}`, () => new HttpResponse("denied", { status: 403 })));
    }
    await expect(syncRfqIntake()).rejects.toThrow();
    await expect(syncRfqIntake()).rejects.toThrow("RFQ sync failed");
    expect(await queuedKeys()).toEqual([]);
  });

  it("does not wait for ever on a server that died while scanning", async () => {
    await setState({ claimId: randomUUID(), status: "running" }, 20_000);
    await expect(syncRfqIntake()).rejects.toThrow("RFQ sync failed");
    await setState({ claimId: randomUUID(), status: "running" }, 31_000);
    expect((await syncRfqIntake()).cooldown).toBe(false);
  });

  it("is refused while intake is switched off", async () => {
    process.env.RFQ_INTAKE_ENABLED = "false";
    clearEnvCache();
    try {
      await expect(syncRfqIntake()).rejects.toThrow("RFQ intake is disabled");
    } finally {
      process.env.RFQ_INTAKE_ENABLED = "true";
      clearEnvCache();
    }
    expect(await db.select().from(developerSettings).where(stateRow)).toEqual([]);
  });
});
