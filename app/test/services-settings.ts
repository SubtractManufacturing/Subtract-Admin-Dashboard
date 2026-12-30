/** Saves and restores `developer_settings` rows. For serial tests only. */
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll } from "vitest";

import { db } from "~/lib/db";
import { developerSettings } from "~/lib/db/schema";

export function ownDeveloperSettings(keys: string[]): void {
  let saved: Array<typeof developerSettings.$inferSelect> = [];
  const clear = () => db.delete(developerSettings).where(inArray(developerSettings.key, keys));
  beforeAll(async () => {
    saved = await db.select().from(developerSettings).where(inArray(developerSettings.key, keys));
    await clear();
  });
  afterAll(async () => {
    await clear();
    if (saved.length) await db.insert(developerSettings).values(saved);
  });
}
