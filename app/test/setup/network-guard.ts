/**
 * Loaded before every Vitest file. Refuses sockets to anything that is not on
 * this machine, so a developer's `.env` can never point a test run at a real
 * database, mailbox, bucket or payment account. Mock HTTP services with
 * `~/test/mocks/server` (MSW answers before a socket is opened).
 *
 * TEST_ALLOW_HOSTS=host1,host2 lets a deliberate exception through, e.g. a
 * disposable database on another machine.
 */
import net from "node:net";

const allowed = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  ...(process.env.TEST_ALLOW_HOSTS ?? "").split(",").filter(Boolean),
]);

const connect = net.Socket.prototype.connect;

function hostOf(args: unknown[]): string {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === "object") {
    const options = first as { path?: string; host?: string };
    return options.path ? "localhost" : (options.host ?? "localhost");
  }
  return typeof first === "number" && typeof args[1] === "string" ? args[1] : "localhost";
}

net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
  const host = hostOf(args);
  if (!allowed.has(host.toLowerCase())) {
    throw new Error(
      `[test network guard] blocked a connection to "${host}". Mock it (app/test/mocks) or set TEST_ALLOW_HOSTS.`,
    );
  }
  return (connect as (...rest: unknown[]) => net.Socket).apply(this, args);
} as typeof connect;
