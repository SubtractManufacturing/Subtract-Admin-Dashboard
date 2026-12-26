import "dotenv/config";
import { setTimeout as delay } from "node:timers/promises";
import { trafficOpen, requireTraffic } from "../app/lib/organizations/gate.server";
import type { Job } from "pg-boss";
import { createEvent } from "../app/lib/events";
import {
  QUEUES,
  type CadConversionPayload,
  type DrawingThumbnailPayload,
  type MockJobPayload,
  type PurgeArchivedLineItemsPayload,
  type SendEmailPayload,
  type RfqImportPayload,
  type RfqReceiptScanPayload,
  getRfqReceiptScanCron,
} from "../app/lib/queue/types";
import { handleCadConversion } from "../app/lib/queue/handlers/cad-conversion";
import { handleDrawingThumbnail } from "../app/lib/queue/handlers/drawing-thumbnail";
import { handlePurgeArchivedLineItems } from "../app/lib/queue/handlers/purge-archived-line-items";
import { handleSendEmail } from "../app/lib/queue/handlers/send-email";
import {
  checkWorkerQueueDatabase,
  startWorkerQueue,
  stopWorkerQueue,
} from "../app/lib/queue/worker.server";
import {
  createWorkerHealthServer,
  getWorkerHealthPort,
} from "../app/lib/queue/worker-health.server";
import {
  handleRfqImport,
  handleRfqReceiptScan,
} from "../app/lib/queue/handlers/rfq-intake";

let isShuttingDown = false;

async function handleMockJob(jobs: Job<MockJobPayload>[]) {
  for (const job of jobs) {
    const start = Date.now();
    console.log(`[Worker] Processing ${job.name} job ${job.id}`, job.data);

    try {
      await createEvent({
        entityType: "system",
        entityId: "worker",
        eventType: "mock_job_completed",
        eventCategory: "system",
        title: "Mock worker job completed",
        description: `Processed: ${job.data.message}`,
        metadata: {
          jobId: job.id,
          queue: job.name,
          triggeredAt: job.data.triggeredAt,
          completedAt: new Date().toISOString(),
          durationMs: Date.now() - start,
        },
      });

      console.log(`[Worker] Job ${job.id} completed in ${Date.now() - start}ms`);
    } catch (error) {
      console.error(`[Worker] Job ${job.id} failed:`, error);
      throw error;
    }
  }
}

function gated<T>(handler: (jobs: Job<T>[]) => Promise<void>) {
  return async (jobs: Job<T>[]) => {
    await requireTraffic();
    await handler(jobs);
  };
}

async function main() {
  console.log("[Worker] Starting pg-boss worker process...");
  console.log(`[Worker] NODE_ENV=${process.env.NODE_ENV ?? "undefined"}`);

  // Start the health endpoint first so container healthchecks can report
  // "starting" (503) instead of connection refused while pg-boss boots.
  const health = createWorkerHealthServer({
    port: getWorkerHealthPort(),
    checkDatabase: checkWorkerQueueDatabase,
  });
  await health.start();
  console.log(`[Worker] Health endpoint listening on :${health.port()}/health`);

  const boss = await startWorkerQueue();

  const shutdown = async (signal: string) => {
    if (isShuttingDown) {
      return;
    }

    isShuttingDown = true;
    console.log(`[Worker] Received ${signal}, shutting down...`);
    health.setPhase("shutting_down");
    await stopWorkerQueue();
    await health.stop();
    process.exit(0);
  };

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });

  // Keep health checks available without consuming retry budgets in Shadow.
  health.setPhase("ready");
  while (!isShuttingDown && !(await trafficOpen())) await delay(2000);
  if (isShuttingDown) return;

  await boss.work<MockJobPayload>(QUEUES.MOCK_JOB, { batchSize: 1 }, gated(handleMockJob));
  console.log(`[Worker] Listening on queue: ${QUEUES.MOCK_JOB}`);

  await boss.work<CadConversionPayload>(
    QUEUES.CAD_CONVERSION,
    { batchSize: 1 },
    gated(handleCadConversion),
  );
  console.log(`[Worker] Listening on queue: ${QUEUES.CAD_CONVERSION}`);

  await boss.work<DrawingThumbnailPayload>(
    QUEUES.DRAWING_THUMBNAIL,
    { batchSize: 1 },
    gated(handleDrawingThumbnail),
  );
  console.log(`[Worker] Listening on queue: ${QUEUES.DRAWING_THUMBNAIL}`);

  await boss.work<SendEmailPayload>(
    QUEUES.SEND_EMAIL,
    // Metadata tells the handler which attempt is the last. It checks the gate itself, so
    // that a message whose retries run out during maintenance is reported as not sent.
    { batchSize: 1, includeMetadata: true },
    handleSendEmail,
  );
  console.log(`[Worker] Listening on queue: ${QUEUES.SEND_EMAIL}`);

  await boss.work<PurgeArchivedLineItemsPayload>(
    QUEUES.PURGE_ARCHIVED_LINE_ITEMS,
    { batchSize: 1 },
    gated(handlePurgeArchivedLineItems),
  );
  console.log(`[Worker] Listening on queue: ${QUEUES.PURGE_ARCHIVED_LINE_ITEMS}`);

  await boss.schedule(
    QUEUES.PURGE_ARCHIVED_LINE_ITEMS,
    "0 * * * *",
    { triggeredAt: new Date().toISOString() },
  );
  console.log(
    `[Worker] Scheduled hourly purge: ${QUEUES.PURGE_ARCHIVED_LINE_ITEMS}`,
  );

  await boss.work<RfqImportPayload>(
    QUEUES.RFQ_IMPORT,
    { batchSize: 1 },
    gated(handleRfqImport),
  );
  console.log(`[Worker] Listening on queue: ${QUEUES.RFQ_IMPORT}`);

  await boss.work<RfqReceiptScanPayload>(
    QUEUES.RFQ_RECEIPT_SCAN,
    { batchSize: 1 },
    gated(handleRfqReceiptScan),
  );
  const rfqReceiptScanCron = getRfqReceiptScanCron();
  await boss.schedule(
    QUEUES.RFQ_RECEIPT_SCAN,
    rfqReceiptScanCron,
    { triggeredAt: new Date().toISOString() },
    { missed: "once" },
  );
  console.log(
    `[Worker] Scheduled ${QUEUES.RFQ_RECEIPT_SCAN} cron: ${rfqReceiptScanCron}`,
  );

  console.log("[Worker] Ready and waiting for jobs");
}

main().catch((error) => {
  console.error("[Worker] Fatal startup error:", error);
  process.exit(1);
});
