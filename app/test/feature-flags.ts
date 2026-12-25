/** Saves and restores `feature_flags`. For serial tests only. */
import { afterAll, beforeAll } from "vitest";

import { db } from "~/lib/db";
import { featureFlags } from "~/lib/db/schema";
import type { FEATURE_FLAGS } from "~/lib/featureFlags";

type FlagKey = (typeof FEATURE_FLAGS)[keyof typeof FEATURE_FLAGS];

export function ownFeatureFlags() {
  let saved: Array<typeof featureFlags.$inferSelect> = [];
  beforeAll(async () => {
    saved = await db.select().from(featureFlags);
  });
  afterAll(async () => {
    await db.delete(featureFlags);
    if (saved.length) await db.insert(featureFlags).values(saved);
  });
  return {
    set: (key: FlagKey, enabled: boolean) =>
      db
        .insert(featureFlags)
        .values({ key, name: key, enabled })
        .onConflictDoUpdate({ target: featureFlags.key, set: { enabled } }),
  };
}
