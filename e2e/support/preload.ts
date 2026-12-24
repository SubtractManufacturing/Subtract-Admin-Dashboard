/**
 * Loaded into the web server and the worker with `node --import`. Answers every
 * third-party call from the shared mock handlers, appends it to the outbox the
 * specs read, and blocks sockets to any other machine.
 */
import { appendFileSync } from "node:fs";
import { setupServer } from "msw/node";

import "../../app/test/setup/network-guard";
import { createHandlers } from "../../app/test/mocks/handlers";

const outbox = process.env.E2E_OUTBOX;
if (!outbox) throw new Error("E2E_OUTBOX is not set; this preload is only for the e2e stack.");

setupServer(
  ...createHandlers((call) => appendFileSync(outbox, `${JSON.stringify(call)}\n`)),
).listen({ onUnhandledRequest: "bypass" }); // unmatched hosts then hit the network guard
