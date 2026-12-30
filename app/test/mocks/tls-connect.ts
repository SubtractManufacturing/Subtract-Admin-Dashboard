/**
 * Stripe's client sends nothing until its TLS socket has connected, and MSW
 * "connects" its mock socket only once something is sent: each waits for the
 * other. While services are mocked, report https sockets as already connected.
 * Call after `server.listen()`; returns the undo.
 */
import type { ClientRequest } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

export function reportMockedTlsAsConnected(): () => void {
  const mocked = https.request;
  const request = mocked as (...args: unknown[]) => ClientRequest;
  https.request = ((...args: unknown[]) =>
    request(...args).prependOnceListener("socket", (socket) => {
      Object.assign(socket, { connecting: false });
    })) as typeof https.request;
  syncBuiltinESMExports();
  return () => {
    https.request = mocked;
    syncBuiltinESMExports();
  };
}
