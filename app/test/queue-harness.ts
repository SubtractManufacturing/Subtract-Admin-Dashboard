/**
 * Real pg-boss for the serial layer: jobs come from the real producer and are
 * handed to the real handlers, with the same complete / fail bookkeeping the
 * worker does. `runDue` drives one job at a time so a test can step through
 * retries without waiting for the backoff.
 */
import type { Job, JobWithMetadata, PgBoss } from "pg-boss";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll } from "vitest";

import { db } from "~/lib/db";
import type { QueueName } from "~/lib/queue/types";
import { startWorkerQueue, stopWorkerQueue } from "~/lib/queue/worker.server";

export function useQueue(...queues: QueueName[]) {
  let boss: PgBoss;

  const clear = async () => {
    for (const queue of queues) await boss.deleteAllJobs(queue);
  };

  beforeAll(async () => {
    boss = await startWorkerQueue();
    await clear();
  });
  afterAll(async () => {
    await clear();
    const producer = await global.__pgBossProducer;
    await producer?.stop({ graceful: false });
    global.__pgBossProducer = undefined;
    await stopWorkerQueue();
  });

  return {
    boss: () => boss,
    clear,
    jobs: <T>(queue: QueueName) => boss.findJobs<T>(queue) as Promise<JobWithMetadata<T>[]>,

    /** Pretends the retry backoff or send delay has passed. */
    async skipDelay(queue: QueueName) {
      await db.execute(sql`update pgboss.job set start_after = now() - interval '1 second' where name = ${queue}`);
    },

    /** Runs the next due job. Returns null when nothing is due. */
    async runDue<T extends object>(
      queue: QueueName,
      handler: (jobs: Job<T>[]) => Promise<void>,
    ): Promise<{ job: Job<T>; error: Error | null } | null> {
      const [job] = await boss.fetch<T>(queue, { includeMetadata: true });
      if (!job) return null;
      try {
        await handler([job]);
        await boss.complete(queue, job.id);
        return { job, error: null };
      } catch (error) {
        await boss.fail(queue, job.id, { message: String(error) });
        return { job, error: error as Error };
      }
    },
  };
}
