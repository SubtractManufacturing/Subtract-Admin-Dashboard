import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearEnvCache } from "../env.server";
import { convertLegacy } from "./transfer-legacy.server";
import {
  decrypt,
  destination,
  encrypt,
  fingerprint,
  routing,
  settings,
  validate,
  type Bundle,
} from "./transfer-format.server";
const source = "a".repeat(20),
  target = "b".repeat(20);
const bundle: Bundle = {
  version: 1,
  source,
  target,
  exportedAt: new Date().toISOString(),
  format: "shadow",
  rows: [],
  groups: [],
};
beforeEach(() => {
  for (const key of ["CUTOVER_PRODUCTION_TARGET", "CUTOVER_REHEARSAL_TARGET", "CUTOVER_LOCAL_ID"]) {
    vi.stubEnv(key, undefined);
    vi.stubEnv(key + "_FILE", undefined);
  }
  vi.stubEnv("CUTOVER_TRANSFER_KEY", "ab".repeat(32));
  vi.stubEnv("CUTOVER_TRANSFER_KEY_FILE", undefined);
  clearEnvCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearEnvCache();
});
it("distinguishes physical projects including pooler hosts and refuses wrong targets", () => {
  expect(
    destination(
      "postgres://postgres." +
        source +
        "@aws-0.region.pooler.supabase.com:6543/postgres",
    ),
  ).toBe(source);
  expect(
    destination("postgres://postgres@db." + target + ".supabase.co/postgres"),
  ).toBe(target);
  expect(() => routing(target, source)).toThrow();
  vi.stubEnv("CUTOVER_REHEARSAL_TARGET", source);
  vi.stubEnv("CUTOVER_PRODUCTION_TARGET", target);
  clearEnvCache();
  expect(routing(target, source)).toBe("rehearsal");
  expect(() => routing(source, target)).toThrow();
  expect(() => routing(target, target)).toThrow();
  expect(() => routing("c".repeat(20), source)).toThrow();
});
it("requires distinct configured identities even for identical loopback URLs", () => {
  const url = "postgres://localhost:5432/postgres";
  expect(() => destination(url)).toThrow("CUTOVER_LOCAL_ID");
  vi.stubEnv("CUTOVER_LOCAL_ID", "local-0123456789abcdef");
  clearEnvCache();
  const first = destination(url);
  vi.stubEnv("CUTOVER_LOCAL_ID", "local-abcdef0123456789");
  clearEnvCache();
  expect(() => routing(first, destination(url))).toThrow("Wrong destination");
});
it("round trips a JSON-escaped fingerprint longer than either name", () => {
  const final = { displayName: "\\".repeat(4096), companyName: null, contactName: null };
  const hash = "f".repeat(64);
  const file = encrypt({ ...bundle, rows: [{
    key: "customer:1", expected: hash, content: hash, final, status: "review",
    mark: { by: "qa", at: bundle.exportedAt }, result: fingerprint(final), reason: null,
  }] });
  expect(decrypt(file).rows[0].result).toBe(fingerprint(final));
});
it("authenticates the entire file and rejects malformed input or an invalid key", () => {
  const file = encrypt(bundle);
  expect(decrypt(file)).toEqual(bundle);
  const damaged = Buffer.from(file);
  damaged[damaged.length - 1] ^= 1;
  expect(() => decrypt(damaged)).toThrow();
  expect(() => decrypt(Buffer.from("{}"))).toThrow();
  vi.stubEnv("CUTOVER_TRANSFER_KEY", "cd".repeat(32));
  clearEnvCache();
  expect(() => decrypt(file)).toThrow();
  for (const value of [undefined, "bad"]) {
    vi.stubEnv("CUTOVER_TRANSFER_KEY", value);
    clearEnvCache();
    expect(() => settings()).toThrow();
  }
  for (const extra of [
    { version: 2 },
    { sql: "drop table" },
    { credentials: {} },
    { events: [] },
    { rows: [{ key: "customer:0" }] },
  ])
    expect(() => validate({ ...bundle, ...extra })).toThrow();
});
it("converts paired snapshot and plan, preserving holds and requiring edit evidence", () => {
  const at = "2026-12-17 01:00:00",
    by = "qa",
    checksum = "f".repeat(64);
  const baseline = [1, 2, 3].map((id) => ({
    kind: "customer",
    id,
    created: at,
    updated: at,
    archived: false,
    fields: { displayName: "Old", companyName: null, contactName: null },
    other_hash: "a".repeat(64),
  }));
  const rows = baseline.map((b) => {
    const fields = { ...b.fields, displayName: b.id === 2 ? "Old" : "New" };
    return {
      ...b,
      fields,
      reviewed_by: by,
      reviewed_at: at,
      result_fingerprint: fingerprint(fields),
      edits: b.id === 2 ? [] : [{ at, by, fields: { displayName: "New" } }],
    };
  });
  const { version, exportedAt } = bundle;
  const snap = {
    version,
    source,
    target,
    capturedUTC: exportedAt,
    backupUTC: at,
    rows,
    baseline,
  };
  const plan = {
    version,
    source,
    target,
    report: { sha256: checksum, captured: exportedAt },
    records: rows.map((r, i) => ({
      kind: r.kind,
      id: r.id,
      status: ["edit", "mark only", "hold"][i],
      changes: i === 1 ? {} : { displayName: "New" },
      reviewedBy: by,
      reviewedAt: at,
      resultFingerprint: r.result_fingerprint,
      expected: baseline[i],
    })),
  };
  const result = convertLegacy(snap, plan, checksum);
  expect(decrypt(encrypt(result)).rows.map((r) => r.status)).toEqual([
    "review",
    "review",
    "hold",
  ]);
  expect(() => convertLegacy(snap, plan, "wrong")).toThrow();
  // Postgres timestamps the audit event. The app timestamps both the edit
  // and the review, and its clock can lag behind the database.
  rows[0].edits[0].at = "2026-12-17 01:00:27.581392";
  expect(convertLegacy(snap, plan, checksum).rows[0].status).toBe("review");
  rows[0].updated = "2026-12-17 01:00:00.001";
  expect(convertLegacy(snap, plan, checksum).rows[0].status).toBe("hold");
  rows[0].updated = at;
  rows[0].edits[0].by = "another reviewer";
  expect(convertLegacy(snap, plan, checksum).rows[0].status).toBe("hold");
  rows[0].edits = [];
  expect(convertLegacy(snap, plan, checksum).rows[0].status).toBe("hold");
  expect(() =>
    validate({ ...result, rows: [...result.rows, result.rows[0]] }),
  ).toThrow();
  expect(() =>
    validate({
      ...result,
      rows: [{ ...result.rows[0], key: "customer:2147483648" }],
    }),
  ).toThrow();
});
