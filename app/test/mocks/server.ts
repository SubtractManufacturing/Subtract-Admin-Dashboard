/**
 * Import this in a Vitest file to mock third-party HTTP services:
 *
 *   import { mockServices } from "~/test/mocks/server";
 *   const services = mockServices();
 *   ...
 *   expect(services.calls("postmark")).toHaveLength(1);
 *   services.use(http.post("https://api.postmarkapp.com/email", () => HttpResponse.error()));
 *
 * Handlers added with `use` last for one test. A request no handler matches
 * fails the test; localhost (Postgres, S3Mock) passes through.
 */
import { setupServer } from "msw/node";
import type { HttpHandler } from "msw";
import { afterAll, afterEach, beforeAll } from "vitest";

import { createHandlers } from "./handlers";
import type { RecordedCall } from "./recorder";
import { reportMockedTlsAsConnected } from "./tls-connect";

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//;

export function mockServices() {
  let recorded: RecordedCall[] = [];
  const server = setupServer(...createHandlers((call) => void recorded.push(call)));

  let restoreTls = () => {};
  beforeAll(() => {
    server.listen({
      onUnhandledRequest(request, print) {
        if (!LOCAL.test(request.url)) print.error();
      },
    });
    restoreTls = reportMockedTlsAsConnected();
  });
  afterEach(() => {
    server.resetHandlers();
    recorded = [];
  });
  afterAll(() => {
    restoreTls();
    server.close();
  });

  return {
    use: (...handlers: HttpHandler[]) => server.use(...handlers),
    calls: (service?: RecordedCall["service"], operation?: string) =>
      recorded.filter(
        (call) =>
          (!service || call.service === service) &&
          (!operation || call.operation === operation),
      ),
  };
}
