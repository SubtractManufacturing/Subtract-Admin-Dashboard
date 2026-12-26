import { afterEach, beforeEach, expect, it, vi } from "vitest";

import packageJson from "../../package.json";
import { getAppConfig } from "./config.server";
import { clearEnvCache } from "./env.server";

beforeEach(clearEnvCache);
afterEach(() => {
  vi.unstubAllEnvs();
  clearEnvCache();
});

it.each([
  ["1.12.0", "v1.12.0"],
  ["v1.12.0", "v1.12.0"],
  ["", `v${packageJson.version}`],
])("shows release %j as %s", (release, shown) => {
  vi.stubEnv("RELEASE_VERSION", release);
  expect(getAppConfig().version).toBe(shown);
});

it.each([
  ["production", "Production"],
  ["development", "Development"],
  ["test", "Development"],
])("labels NODE_ENV=%s as %s", (nodeEnv, label) => {
  vi.stubEnv("NODE_ENV", nodeEnv);
  expect(getAppConfig().environment).toBe(label);
});
