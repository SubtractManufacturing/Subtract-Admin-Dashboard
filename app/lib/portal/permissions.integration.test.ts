import { expect, it, vi } from "vitest";
// One connection, so the last query reuses the one that switched roles.
vi.hoisted(() => {
  process.env.DATABASE_POOL_MAX = "1";
});
import { client } from "~/lib/db/client";
import { hasLocalDatabase } from "~/test/portal-database";
import { verifyPortalPermissions } from "./permissions.server";

// Other suites share this database, so nothing here changes a role or grant.
// This fails until the reviewed migration holds every portal permission,
// including the membership that a superuser login does not need.
it.skipIf(!hasLocalDatabase())("finds every portal permission in the migrated database", async () => {
  expect(await verifyPortalPermissions(client)).toEqual([]);
  const [session] = await client`select current_user = session_user as restored`;
  expect(session).toEqual({ restored: true });
});
