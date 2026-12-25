import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function lockIn(mode: "production" | "development") {
  vi.stubEnv("NODE_ENV", mode);
  vi.resetModules();
  return import("./advisory-lock");
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("withAdvisoryLock", () => {
  it.each(["production", "development"] as const)("in %s returns the work's result, or its error", async (mode) => {
    const { withAdvisoryLock } = await lockIn(mode);
    expect(await withAdvisoryLock(randomUUID(), async () => 7)).toEqual({ success: true, result: 7 });
    const failed = await withAdvisoryLock(randomUUID(), async () => {
      throw new Error("boom");
    });
    expect(failed).toEqual({ success: false, error: "boom" });
  });

  it.fails("BUG: two workers can hold the same lock at once (no callers today)", async () => {
    const { withAdvisoryLock } = await lockIn("production");
    const key = randomUUID();
    const second = vi.fn(async () => undefined);
    const outer = await withAdvisoryLock(key, () => withAdvisoryLock(key, second));
    expect(outer.success).toBe(true);
    expect(second).not.toHaveBeenCalled();
  });
});
