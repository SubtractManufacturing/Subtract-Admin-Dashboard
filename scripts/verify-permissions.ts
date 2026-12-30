// Read-only check of the portal's database permissions (docs/portal-database.md).
import "dotenv/config";
import { runPermissionCheck } from "../app/lib/portal/verify-permissions.server";

// Not process.exit(), which can cut off a long list of problems on a pipe.
process.exitCode = await runPermissionCheck();
