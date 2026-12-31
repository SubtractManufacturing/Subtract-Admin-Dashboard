import "dotenv/config";
import {
  bootstrapStaff,
  listAuthUsers,
  parseStaffSyncArgs,
  refreshStaffRecord,
  STAFF_SYNC_USAGE,
} from "../app/lib/staff-lifecycle.server";
import { createAdminClient } from "../app/lib/supabase.admin.server";

// The Auth project can also hold vendor and customer sign-ins, so an Auth user
// without a staff row is normal and must never be given one in bulk.
async function refreshStaff(): Promise<boolean> {
  const identities = await listAuthUsers(createAdminClient());
  let refreshed = 0;
  let failed = 0;
  for (const identity of identities) {
    try {
      if (await refreshStaffRecord(identity)) refreshed++;
    } catch (error) {
      failed++;
      console.error(`Could not refresh ${identity.id}:`, error);
    }
  }
  const skipped = identities.length - refreshed - failed;
  console.log(`Refreshed ${refreshed} staff. Skipped ${skipped} sign-ins that are not staff.`);
  if (failed) console.error(`${failed} failed.`);
  return failed === 0;
}

async function main(): Promise<boolean> {
  let bootstrap: ReturnType<typeof parseStaffSyncArgs>;
  try {
    bootstrap = parseStaffSyncArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : error}\n\n${STAFF_SYNC_USAGE}`);
    return false;
  }
  if (!bootstrap) return refreshStaff();
  const userId = await bootstrapStaff(createAdminClient(), bootstrap.email, bootstrap.role);
  console.log(`${userId} is now an active ${bootstrap.role}.`);
  return true;
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (error) => {
    console.error("Failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
