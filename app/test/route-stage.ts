/**
 * Side-effect import for route tests: the maintenance gate is open and the
 * cutover stage reads Unlocked, without touching the shared `cutover_state`
 * row that the serial cutover tests own.
 */
import { vi } from "vitest";

import "./unlocked-stage";

vi.mock("~/lib/organizations/gate.server", () => ({
  trafficOpen: async () => true,
  requireTraffic: async () => undefined,
  isUnlocked: async () => true,
  requireUnlocked: async () => undefined,
}));
