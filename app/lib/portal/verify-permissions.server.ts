import type postgres from "postgres";
import { requireEnv } from "~/lib/env.server";

type Verifier = {
  client: postgres.Sql;
  verifyPortalPermissions: (client: postgres.Sql) => Promise<string[]>;
};

/** Runs only after DATABASE_URL is known, because the client connects with it. */
async function loadVerifier(): Promise<Verifier> {
  const [{ client }, { verifyPortalPermissions }] = await Promise.all([
    import("~/lib/db/client"),
    import("./permissions.server"),
  ]);
  return { client, verifyPortalPermissions };
}

const reasons: [codes: RegExp, reason: string][] = [
  [/^ERR_INVALID_URL$/, "DATABASE_URL is not a valid Postgres URL. Percent-encode special characters in the password."],
  [/^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|CONNECT_TIMEOUT)$/, "The database could not be reached. Check that it is running and that this machine can connect to it."],
  [/^(ECONNRESET|CONNECTION_\w+|08\w{3}|57P0\d)$/, "The database closed the connection. Check its status and SSL settings, then try again."],
  [/CERT|^ERR_(SSL|TLS)_/, "The SSL connection failed. Check the certificate and DATABASE_SSL."],
  [/^28\w{3}$/, "The database rejected the login. Check the credentials in DATABASE_URL."],
  [/^3D000$/, "The database named in DATABASE_URL does not exist."],
  [/^53\w{3}$/, "The database is out of connections or resources. Try again later."],
  [/^57014$/, "The check timed out. Try again when the database is less busy."],
  [/^42501$/, "The login in DATABASE_URL may not read the permission catalogs."],
];

/**
 * Explains a failed check without its message. Postgres and Node put the host,
 * port, login or whole URL there. Codes hold none of those.
 */
function explain(error: unknown): string {
  let code = "";
  for (let e = error; e instanceof Error && !code; e = e.cause) {
    if ("code" in e && /^[A-Z0-9_]+$/.test(String(e.code))) code = String(e.code);
  }
  const reason =
    reasons.find(([codes]) => codes.test(code))?.[1] ??
    "An unexpected error stopped the check. Its details are hidden because they can include connection settings.";
  return code ? `${reason} (${code})` : reason;
}

/**
 * Checks the portal's database permissions and closes the connection. Returns
 * the exit code: 0 only when the check finished and found no problems.
 */
export async function runPermissionCheck(load = loadVerifier): Promise<0 | 1> {
  try {
    requireEnv("DATABASE_URL");
  } catch {
    console.error(
      "[portal permissions] Not checked. Set DATABASE_URL, or point DATABASE_URL_FILE at a readable file that contains it. The file wins if both are set.",
    );
    return 1;
  }

  let client: postgres.Sql | undefined;
  try {
    const verifier = await load();
    client = verifier.client;
    const problems = await verifier.verifyPortalPermissions(client);
    if (!problems.length) {
      console.log("[portal permissions] All checks passed.");
      return 0;
    }
    console.error(
      [
        `[portal permissions] ${problems.length} problem(s) found:`,
        ...problems.map((problem) => `  - ${problem}`),
        "Nothing was changed. A developer must fix these in the reviewed migration. See docs/portal-database.md.",
      ].join("\n"),
    );
    return 1;
  } catch (error) {
    console.error(`[portal permissions] Not checked. ${explain(error)}`);
    return 1;
  } finally {
    // A failed close must not replace the result.
    await client?.end({ timeout: 5 }).catch(() => {});
  }
}
