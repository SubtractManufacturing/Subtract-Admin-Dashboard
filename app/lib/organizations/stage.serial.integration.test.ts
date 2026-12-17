/**
 * The stage row and the startup step that records Shadow (ADR-0014).
 * Changes the one stage row, so it runs through vitest.serial.config.ts.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../db";
import { cutoverState, eventLogs } from "../db/schema";
import { getEnv } from "../env.server";
import { dismissEvent, getEventById, getRecentEvents, restoreEvent } from "../events";
import { createCutoverFixture } from "~/test/cutover-fixtures";
import { saveReview } from "./review.server";
import {
  CUTOVER_EVENT_ENTITY,
  CutoverUnlockedError,
  getCutoverStage,
  getLastStageChange,
  recordShadowStage,
  setCutoverStage,
  STAGE_CHANGED_EVENT,
} from "./stage.server";

const run = promisify(execFile);
const fixture = createCutoverFixture("stage");
const repoRoot = path.resolve(__dirname, "../../..");

async function stageEvents() {
  return db
    .select()
    .from(eventLogs)
    .where(
      and(
        eq(eventLogs.entityType, CUTOVER_EVENT_ENTITY.entityType),
        eq(eventLogs.entityId, CUTOVER_EVENT_ENTITY.entityId),
        eq(eventLogs.eventType, STAGE_CHANGED_EVENT),
      ),
    );
}

/** Sync's own records among the given events (there may be none). */
const syncEvents = (events: Array<{ entityType: string; entityId: string; eventType: string }>) =>
  events.filter(
    (event) =>
      event.entityType === CUTOVER_EVENT_ENTITY.entityType &&
      event.entityId === CUTOVER_EVENT_ENTITY.entityId &&
      event.eventType !== STAGE_CHANGED_EVENT,
  ).length;

/** Runs the real startup step as its own process, as `prestart` does. */
function startupStep(overrides: Record<string, string>) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  // A `*_FILE` variable wins over the plain one; an override must be the one used.
  if (overrides.DATABASE_URL) delete env.DATABASE_URL_FILE;
  return run(process.execPath, ["--import", "tsx", "scripts/cutover-startup.ts"], {
    cwd: repoRoot,
    env,
  });
}

let enteredShadow = false;
beforeAll(async () => {
  if (!getEnv("DATABASE_URL")) {
    throw new Error("DATABASE_URL is not set; point it at a disposable database.");
  }
  await recordShadowStage();
  enteredShadow = true;
  await fixture.seedUser();
});

const backToShadow = () => setCutoverStage("shadow", { actor: fixture.actor, source: "user" });

beforeEach(async () => {
  await backToShadow();
});

afterAll(async () => {
  if (!enteredShadow) return;
  await backToShadow();
  await fixture.cleanup();
});

describe("the stage row", () => {
  it("is recorded as Shadow by a release start when nothing is recorded, with an Event log", async () => {
    await db.delete(cutoverState);
    expect(await getCutoverStage()).toBeNull();
    const before = (await stageEvents()).length;

    expect(await recordShadowStage()).toEqual({ changed: true, from: null, to: "shadow" });
    expect(await getCutoverStage()).toMatchObject({ stage: "shadow", changedBy: null });
    const events = await stageEvents();
    expect(events).toHaveLength(before + 1);
    expect((await getLastStageChange())?.metadata).toEqual({
      from: null,
      to: "shadow",
      source: "release_start",
    });
  });

  it("writes nothing when the stage is already Shadow", async () => {
    await recordShadowStage();
    const before = await getCutoverStage();
    const events = (await stageEvents()).length;

    expect(await recordShadowStage()).toEqual({ changed: false, from: "shadow", to: "shadow" });
    expect(await getCutoverStage()).toEqual(before);
    expect(await stageEvents()).toHaveLength(events);
  });

  it("logs who changed the stage", async () => {
    const change = await setCutoverStage("switch", { actor: fixture.actor, source: "user" });
    expect(change).toEqual({ changed: true, from: "shadow", to: "switch" });
    expect(await getCutoverStage()).toMatchObject({ stage: "switch", changedBy: fixture.userId });
    expect(await getLastStageChange()).toMatchObject({
      userId: fixture.userId,
      userEmail: fixture.actor.email,
      title: "Cutover stage set to Switch",
      metadata: { from: "shadow", to: "switch", source: "user" },
    });
  });

  it("goes back to Shadow from Switch when this release starts", async () => {
    await setCutoverStage("switch", { actor: fixture.actor, source: "user" });
    expect(await recordShadowStage()).toEqual({ changed: true, from: "switch", to: "shadow" });
    expect(await getCutoverStage()).toMatchObject({ stage: "shadow", changedBy: null });
    expect((await getLastStageChange())?.metadata).toEqual({
      from: "switch",
      to: "shadow",
      source: "release_start",
    });
  });

  it("refuses to leave Unlocked: there is no way back from Unlock but a restore", async () => {
    await setCutoverStage("unlocked", { actor: fixture.actor, source: "user" });
    const before = await getCutoverStage();
    const events = (await stageEvents()).length;

    await expect(recordShadowStage()).rejects.toBeInstanceOf(CutoverUnlockedError);
    expect(await getCutoverStage()).toEqual(before);
    expect(await stageEvents()).toHaveLength(events);
    await backToShadow();
  });

  it("keeps cutover events out of an Event list that asks for that", async () => {
    await setCutoverStage("switch", { actor: fixture.actor, source: "user" });
    await backToShadow();
    const all = await getRecentEvents({ limit: 500 });
    const without = await getRecentEvents({ limit: 500, excludeEntity: CUTOVER_EVENT_ENTITY });
    const isCutover = (event: { entityType: string; entityId: string }) =>
      event.entityType === CUTOVER_EVENT_ENTITY.entityType && event.entityId === CUTOVER_EVENT_ENTITY.entityId;
    expect(all.events.filter(isCutover).length).toBeGreaterThan(0);
    expect(without.events.filter(isCutover)).toEqual([]);
    expect(without.totalCount).toBe(all.totalCount - (await stageEvents()).length - syncEvents(all.events));
  });

  it("applies the same exclusion to details, dismissal and restoration by id", async () => {
    await setCutoverStage("switch", { actor: fixture.actor, source: "user" });
    await backToShadow();
    const event = await getLastStageChange();
    if (!event) throw new Error("Missing stage event");
    const { id } = event;
    expect(await getEventById(id, CUTOVER_EVENT_ENTITY)).toBeNull();
    expect(await dismissEvent(id, "staff@example.invalid", CUTOVER_EVENT_ENTITY)).toBeNull();
    expect(await getEventById(id)).toMatchObject({ isDismissed: false });
    expect(await dismissEvent(id, "admin@example.invalid")).toMatchObject({ isDismissed: true });
    expect(await restoreEvent(id, CUTOVER_EVENT_ENTITY)).toBeNull();
    expect(await getEventById(id)).toMatchObject({ isDismissed: true });
    expect(await restoreEvent(id)).toMatchObject({ isDismissed: false });
  });

  it("lets the review list save in Shadow only", async () => {
    const customer = await fixture.seedCustomer({ displayName: `Stage ${fixture.tag}` });
    const seen = { displayName: customer.displayName, companyName: null, contactName: null };
    for (const stage of ["switch", "unlocked"] as const) {
      await setCutoverStage(stage, { actor: fixture.actor, source: "user" });
      await expect(
        saveReview({ type: "customer", id: customer.id, seen, changes: { companyName: "Late Co" } }, fixture.actor),
      ).rejects.toMatchObject({ name: "ReviewError", status: 409 });
    }
    await backToShadow();
    const [row] = await db.execute<{ company_name: string | null; marks: number }>(sql`
      select company_name,
             (select count(*)::int from cutover_review_marks where legacy_type = 'customer' and legacy_id = ${customer.id}) as marks
      from customers where id = ${customer.id}`);
    expect(row).toEqual({ company_name: null, marks: 0 });
    await saveReview({ type: "customer", id: customer.id, seen, changes: { companyName: "Late Co" } }, fixture.actor);
  });

  it("holds exactly one row", async () => {
    await expect(
      db.insert(cutoverState).values({ id: 2, stage: "shadow" }),
    ).rejects.toThrow();
    expect(await db.select().from(cutoverState)).toHaveLength(1);
  });

  it("stays consistent when two processes start together", async () => {
    await db.delete(cutoverState);
    const before = (await stageEvents()).length;
    const results = await Promise.all([recordShadowStage(), recordShadowStage(), recordShadowStage()]);
    expect(results.filter((result) => result.changed)).toHaveLength(1);
    expect(await db.select().from(cutoverState)).toHaveLength(1);
    expect(await stageEvents()).toHaveLength(before + 1);
  });
});

describe("the startup step", () => {
  it("records Shadow and exits 0", async () => {
    await setCutoverStage("switch", { actor: fixture.actor, source: "user" });
    const { stdout } = await startupStep({});
    expect(stdout).toContain("Stage recorded as Shadow (was switch)");
    expect((await getCutoverStage())?.stage).toBe("shadow");

    const again = await startupStep({});
    expect(again.stdout).toContain("Stage is Shadow.");
  }, 60_000);

  it("exits non-zero when the stage cannot be recorded, so the server does not start", async () => {
    const url = new URL(getEnv("DATABASE_URL")!);
    url.pathname = "/a_database_that_does_not_exist";
    const failure = await startupStep({
      DATABASE_URL: url.toString(),
      CUTOVER_STARTUP_WAIT_MS: "0",
    }).then(
      () => null,
      (error: { code?: number; stderr?: string }) => error,
    );
    expect(failure?.code).toBe(1);
    expect(failure?.stderr).toContain("Refusing to start");
    expect((await getCutoverStage())?.stage).toBe("shadow");
  }, 60_000);

  it("refuses at once when the stage is Unlocked, and leaves it Unlocked", async () => {
    await setCutoverStage("unlocked", { actor: fixture.actor, source: "user" });
    const started = Date.now();
    // Prove immediate refusal even when the parent process disables retries.
    const failure = await startupStep({ CUTOVER_STARTUP_WAIT_MS: "120000" }).then(
      () => null,
      (error: { code?: number; stderr?: string }) => error,
    );
    expect(failure?.code).toBe(1);
    expect(failure?.stderr).toContain("The cutover stage is Unlocked");
    expect(Date.now() - started).toBeLessThan(30_000);
    expect((await getCutoverStage())?.stage).toBe("unlocked");
    await backToShadow();
  }, 60_000);
});
