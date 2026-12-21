// Release B preserves Switch on restart. Shadow starts behind the gate.
import "dotenv/config";

import { client } from "../app/lib/db/client";
import {
  CutoverUnlockedError,
  startReleaseB,
} from "../app/lib/organizations/stage.server";

const RETRY_EVERY_MS = 2_000;

function waitBudgetMs(): number {
  const configured = Number(process.env.CUTOVER_STARTUP_WAIT_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : 120_000;
}

async function main(): Promise<void> {
  const deadline = Date.now() + waitBudgetMs();
  for (;;) {
    try {
      const stage = await startReleaseB();
      console.log(`[cutover] Release B starting in ${stage}.`);
      return;
    } catch (error) {
      if (error instanceof CutoverUnlockedError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (Date.now() >= deadline) {
        throw new Error(`could not record the cutover stage: ${message}`);
      }
      console.warn(`[cutover] Stage not recorded yet (${message}); retrying.`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_EVERY_MS));
    }
  }
}

main()
  .then(() => client.end({ timeout: 5 }))
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(
      "[cutover] Refusing to start:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
