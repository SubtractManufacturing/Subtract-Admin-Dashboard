import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearEnvCache } from "~/lib/env.server";
import { runPermissionCheck } from "./verify-permissions.server";

const url = "postgres://shop_login:hunter2@127.0.0.1:1/private_db";
const secrets = /shop_login|hunter2|127\.0\.0\.1|private_db|postgres:\/\//;

const end = vi.fn(async () => {});
const client = { end } as unknown as postgres.Sql;
const verify = vi.fn<(client: postgres.Sql) => Promise<string[]>>();
const load = vi.fn(async () => ({ client, verifyPortalPermissions: verify }));

let output: string[];
beforeEach(() => {
  vi.clearAllMocks();
  output = [];
  for (const method of ["log", "error"] as const)
    vi.spyOn(console, method).mockImplementation((line) => void output.push(line));
  vi.stubEnv("DATABASE_URL_FILE", undefined);
  vi.stubEnv("DATABASE_URL", url);
  clearEnvCache();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearEnvCache();
});

describe("runPermissionCheck", () => {
  it("succeeds only when the verifier finds nothing", async () => {
    verify.mockResolvedValue([]);
    expect(await runPermissionCheck(load)).toBe(0);
    expect(verify).toHaveBeenCalledWith(client);
    expect(end).toHaveBeenCalledOnce();
  });

  it("lists every problem and fails", async () => {
    verify.mockResolvedValue(["orders: missing SELECT", "portal_shop: anon can read it"]);
    expect(await runPermissionCheck(load)).toBe(1);
    expect(output.join()).toContain("  - orders: missing SELECT\n  - portal_shop: anon can read it");
    expect(end).toHaveBeenCalledOnce();
  });

  it("keeps the result when closing the connection fails", async () => {
    verify.mockResolvedValue([]);
    end.mockRejectedValueOnce(new Error(url));
    expect(await runPermissionCheck(load)).toBe(0);
    expect(output.join()).not.toMatch(secrets);
  });

  it.each([
    ["ECONNREFUSED", /could not be reached/],
    ["28P01", /rejected the login/],
    ["42501", /may not read/],
    ["XX000", /details are hidden/],
    [url, /details are hidden/],
  ])("explains a wrapped %s error without its message", async (code, reason) => {
    verify.mockRejectedValue(new Error(url, { cause: Object.assign(new Error(url), { code }) }));
    expect(await runPermissionCheck(load)).toBe(1);
    expect(output.join()).toMatch(reason);
    expect(output.join()).not.toMatch(secrets);
    expect(end).toHaveBeenCalledOnce();
  });

  it("explains an invalid URL, which stops the client from loading", async () => {
    load.mockImplementationOnce(async () => {
      throw Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL", input: url });
    });
    expect(await runPermissionCheck(load)).toBe(1);
    expect(output.join()).toMatch(/not a valid Postgres URL/);
    expect(output.join()).not.toMatch(secrets);
  });

  // postgres.js would otherwise fall back to PGHOST or localhost.
  it.each([
    ["DATABASE_URL", ""],
    ["DATABASE_URL_FILE", "/private_db/missing"],
  ])("refuses to connect with an unusable %s", async (name, value) => {
    vi.stubEnv(name, value);
    clearEnvCache();
    expect(await runPermissionCheck(load)).toBe(1);
    expect(load).not.toHaveBeenCalled();
    expect(output.join()).toMatch(/DATABASE_URL_FILE/);
    expect(output.join()).not.toMatch(secrets);
  });
});

describe("db:verify-permissions", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "verify-permissions-"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads the secret file, hides the connection and exits with 1", async () => {
    const file = path.join(dir, "database_url");
    writeFileSync(file, url + "\n");
    const { code, text } = await new Promise<{ code: unknown; text: string }>((resolve) =>
      execFile(
        process.execPath,
        ["--import", "tsx", "scripts/verify-permissions.ts"],
        // A .env on this computer cannot replace these.
        { env: { ...process.env, DATABASE_URL_FILE: file, DATABASE_URL: "" } },
        (error, stdout, stderr) => resolve({ code: error?.code ?? 0, text: stdout + stderr }),
      ),
    );
    expect(text).toMatch(/could not be reached.*\(ECONNREFUSED\)/);
    expect(text).not.toMatch(secrets);
    expect(code).toBe(1);
  }, 60_000);
});
