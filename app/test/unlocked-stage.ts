// These #202 suites exercise the post-Unlock API concurrently with Shadow
// review tests. Substitute only stage selection, never shared database state.
// Serial cutover tests exercise the real stage locks and transitions.
import { vi } from "vitest";
vi.mock("~/lib/organizations/write-stage.server", () => ({
  writeStage: async () => "unlocked",
  unlockedWrite: async () => undefined,
}));
