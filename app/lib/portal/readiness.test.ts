import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearEnvCache } from "~/lib/env.server";

const { verify, client } = vi.hoisted(() => ({
  verify: vi.fn<(sql: unknown) => Promise<string[]>>(),
  client: {},
}));
vi.mock("~/lib/db/client", () => ({ client }));
vi.mock("./permissions.server", () => ({ verifyPortalPermissions: verify }));

const PORTAL = "https://portal.test";
const STAFF = "https://admin.test";
const log = vi.spyOn(console, "error");

/** A new server process: the result is kept for the life of the module. */
async function boot() {
  vi.resetModules();
  return import("./readiness.server");
}
const get = (origin = PORTAL) => new Request(origin + "/portal/login");
const post = (origin?: string, url = PORTAL) =>
  new Request(url + "/portal/login", { method: "POST", headers: origin ? { Origin: origin } : {} });
const logged = () => log.mock.calls.flat().join("\n");

beforeEach(() => {
  vi.stubEnv("PORTAL_ORIGIN", PORTAL);
  vi.stubEnv("PUBLIC_APP_URL", STAFF);
  clearEnvCache();
  verify.mockReset().mockResolvedValue([]);
  log.mockReset().mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  clearEnvCache();
});

it("starts once when the server loads, and requests share that result", async () => {
  vi.resetModules();
  await import("~/entry.server");
  expect(verify).toHaveBeenCalledExactlyOnceWith(client);
  const { requirePortalHost, requirePortalPost } = await import("./readiness.server");
  await Promise.all([requirePortalHost(get()), requirePortalPost(post(PORTAL))]);
  expect(verify).toHaveBeenCalledOnce();
  expect(log).not.toHaveBeenCalled();
});

it.each([undefined, STAFF])("does not start while PORTAL_ORIGIN is %s", async (origin) => {
  vi.stubEnv("PORTAL_ORIGIN", origin);
  clearEnvCache();
  vi.resetModules();
  await import("~/entry.server");
  expect(verify).not.toHaveBeenCalled();
});

it("checks on the first request when nothing started it, and holds requests until it ends", async () => {
  let finish!: (issues: string[]) => void;
  verify.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const { requirePortalHost } = await boot();
  const opened = vi.fn();
  const requests = [get(), get()].map((request) => requirePortalHost(request).then(opened));
  await new Promise((resolve) => setImmediate(resolve));
  expect(opened).not.toHaveBeenCalled();
  finish([]);
  await Promise.all(requests);
  expect(opened).toHaveBeenCalledTimes(2);
  expect(verify).toHaveBeenCalledOnce();
});

it("refuses the staff host without checking", async () => {
  const { requirePortalHost, requirePortalPost } = await boot();
  await expect(requirePortalHost(get(STAFF))).rejects.toMatchObject({ status: 404 });
  await expect(requirePortalPost(post(PORTAL, STAFF))).rejects.toMatchObject({ status: 404 });
  expect(verify).not.toHaveBeenCalled();
});

it("accepts portal forms only from the portal's own pages", async () => {
  const { requirePortalPost } = await boot();
  await expect(requirePortalPost(post(PORTAL))).resolves.toBeUndefined();
  // A proxy may report plain HTTP.
  await expect(requirePortalPost(post(PORTAL, "http://portal.test"))).resolves.toBeUndefined();
  for (const origin of [undefined, "null", STAFF, "http://portal.test", PORTAL + ".evil.test"])
    await expect(requirePortalPost(post(origin))).rejects.toMatchObject({ status: 403 });
  await expect(requirePortalPost(get())).rejects.toMatchObject({ status: 405 });
});

const refused = Object.assign(new Error("login app at db.internal refused"), { code: "28P01" });
it.each<[string, () => Promise<string[]>, string, string]>([
  ["wrong permissions", async () => ["Grant SELECT on orders.", "Second issue."], "- Second issue.", "Grant SELECT on orders. Run"],
  ["a driver error", () => Promise.reject(refused), "(28P01)", "could not be checked"],
  ["a wrapped error", () => Promise.reject(new Error("select private", { cause: refused })), "(28P01)", "could not be checked"],
  ["an error thrown directly", () => { throw new Error("private"); }, "(unexpected error)", "could not be checked"],
  ["a malformed result", async () => undefined as never, "(unexpected error)", "could not be checked"],
])("stays closed after %s", async (_name, result, detail, problem) => {
  verify.mockImplementation(result);
  const { requirePortalHost, portalPermissionProblem } = await boot();
  for (let i = 0; i < 2; i++) {
    const response: Response = await requirePortalHost(get()).then(
      () => { throw new Error("opened"); },
      (error) => error,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.text()).toBe("The portal is temporarily unavailable.");
  }
  expect(verify).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledOnce();
  expect(logged()).toContain(detail);
  expect(logged()).toContain("npm run db:verify-permissions");
  const shown = await portalPermissionProblem();
  expect(shown).toContain(problem);
  expect(shown + logged()).not.toMatch(/private|db\.internal|login app/);
});

it("closes on a stalled check and ignores a late success", async () => {
  vi.useFakeTimers();
  let finish!: (issues: string[]) => void;
  verify.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const { requirePortalHost } = await boot();
  const first = expect(requirePortalHost(get())).rejects.toMatchObject({ status: 503 });
  await vi.advanceTimersByTimeAsync(30_000);
  await first;
  finish([]);
  await expect(requirePortalHost(get())).rejects.toMatchObject({ status: 503 });
  expect(logged()).toContain("(TIMEOUT)");
});
