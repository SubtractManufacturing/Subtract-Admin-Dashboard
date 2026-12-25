/**
 * Loaded into the web server and the worker with `node --import`. Answers every
 * third-party call from the shared mock handlers, appends it to the outbox the
 * specs read, and blocks sockets to any other machine.
 */
import { appendFileSync } from "node:fs";
import type { ClientRequest } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

import "../../app/test/setup/network-guard";
import { CONVERSION_TEST_URL, createHandlers } from "../../app/test/mocks/handlers";
import { glb } from "./files";

const outbox = process.env.E2E_OUTBOX;
if (!outbox) throw new Error("E2E_OUTBOX is not set; this preload is only for the e2e stack.");

setupServer(
  // The browser draws converted models, so here the mesh has to be a real one.
  http.get(`${CONVERSION_TEST_URL}/download/:id`, () =>
    HttpResponse.arrayBuffer(new Uint8Array(glb()).buffer, {
      headers: { "content-disposition": 'attachment; filename="part.glb"' },
    }),
  ),
  ...createHandlers((call) => appendFileSync(outbox, `${JSON.stringify(call)}\n`)),
).listen({ onUnhandledRequest: "bypass" }); // unmatched hosts then hit the network guard

// Stripe's client sends nothing until its TLS socket has connected, and MSW
// "connects" its mock socket only once something is sent: each waits for the
// other. Every https host is mocked here, so report the socket as connected.
const mockedRequest = https.request as (...args: unknown[]) => ClientRequest;
https.request = ((...args: unknown[]) =>
  mockedRequest(...args).prependOnceListener("socket", (socket) => {
    Object.assign(socket, { connecting: false });
  })) as typeof https.request;
syncBuiltinESMExports();
