import { beforeEach, expect, it, vi } from "vitest";
import { testUuid } from "~/test/ids";
import { loadJobs } from "./jobs.server";

// Runs the real Drizzle selections with in-memory query results.
const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("~/lib/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return { db: drizzle(query) };
});

const actor = {
  kind: "vendor",
  source: "staff",
  userId: "dev",
  email: "dev@example.org",
  vendorAccountId: testUuid(1),
} as const;
const partId = testUuid(2);
const drawingId = testUuid(3);
const saved = {
  mesh: "https://storage.test/private/mesh/secret-plate.glb",
  file: "private/source/v1/secret-plate.step",
  cad: '[1, "private/source/v1/secret-plate.step"]' as string | null,
  drawing: "private/drawings/secret-plate.pdf",
  version: 1,
};

async function load(change: Partial<typeof saved> = {}, lines = 1) {
  const file = { ...saved, ...change };
  query.mockReset();
  const order = ["SO-42", "Shipped", actor.vendorAccountId, false];
  query.mockResolvedValueOnce({
    rows: [[...order, 42, false, null, null, null, false]],
  });
  query.mockResolvedValueOnce({
    rows: Array.from({ length: lines }, () => [
      ...[42, "Line", 2, partId, "Plate", null, null, null],
      ...[false, true, "glb", file.mesh, file.file, file.cad],
    ]),
  });
  query.mockResolvedValueOnce({
    rows: [[partId, drawingId, file.version, file.drawing, true]],
  });
  const [job] = await loadJobs(actor, { view: "past" });
  return job;
}
async function keys(change?: Partial<typeof saved>) {
  const { mesh, files } = (await load(change)).parts[0];
  const drawing = files.find((file) => file.kind === "drawing");
  return { mesh: mesh?.previewKey, drawing: drawing?.previewKey };
}

beforeEach(() => {
  vi.useRealTimers();
});

it("returns opaque keys for the model and drawing only, with no extra queries", async () => {
  const job = await load();
  expect(query).toHaveBeenCalledTimes(3);
  const key = expect.stringMatching(/^[0-9a-f]{64}$/);
  expect(job.parts).toEqual([
    {
      name: "Plate",
      quantity: 2,
      material: null,
      tolerance: null,
      finishing: null,
      thumbnailId: null,
      mesh: { id: "mesh-" + partId, format: "glb", previewKey: key },
      files: [
        { kind: "cad", id: "cad-" + partId },
        {
          kind: "drawing",
          id: "drawing-" + drawingId,
          thumbnailId: "drawing-thumbnail-" + drawingId,
          previewKey: key,
        },
      ],
    },
  ]);
  expect(JSON.stringify(job)).not.toMatch(/private|secret|storage\.test/);
});

it("keeps keys the same across refreshes, processes and repeated lines", async () => {
  const first = await keys();
  vi.useFakeTimers({ now: new Date("2030-01-01") });
  expect(await keys()).toEqual(first);
  vi.useRealTimers();
  const { parts } = await load({}, 2);
  expect(parts.map((part) => part.mesh?.previewKey)).toEqual([
    first.mesh,
    first.mesh,
  ]);
  vi.resetModules();
  const fresh = await import("./jobs.server");
  expect(fresh.loadJobs).not.toBe(loadJobs);
  const replies = await Promise.all(
    query.mock.results.map((result) => result.value),
  );
  query.mockReset();
  for (const reply of replies) query.mockResolvedValueOnce(reply);
  const [job] = await fresh.loadJobs(actor, { view: "past" });
  expect(job.parts).toEqual(parts);
});

it.each<[string, Partial<typeof saved>]>([
  ["mesh location", { mesh: "https://storage.test/private/mesh/new.glb" }],
  // The converted mesh can be written over the old one.
  ["CAD version", { cad: '[2, "private/source/v1/secret-plate.step"]' }],
  ["CAD object", { cad: '[1, "private/source/v2/secret-plate.step"]' }],
  ["CAD without a version record", { cad: null }],
  ["original CAD file", { file: "private/source/v2/secret-plate.step" }],
])("changes only the model key with the %s", async (_name, change) => {
  const before = await keys();
  const after = await keys(change);
  expect(after.mesh).not.toBe(before.mesh);
  expect(after.drawing).toBe(before.drawing);
});

it.each<[string, Partial<typeof saved>]>([
  ["object", { drawing: "private/drawings/new.pdf" }],
  ["version", { version: 2 }],
])("changes only the drawing key with its %s", async (_name, change) => {
  const before = await keys();
  const after = await keys(change);
  expect(after.drawing).not.toBe(before.drawing);
  expect(after.mesh).toBe(before.mesh);
});

it("takes the newest current CAD without repeating the line", async () => {
  await load();
  const text = query.mock.calls[1][0].replace(/\s+/g, " ");
  expect(text).toContain(
    '(select json_build_array("cad_file_versions"."version", "cad_file_versions"."s3_key")::text from "cad_file_versions" where',
  );
  expect(text).toContain('order by "cad_file_versions"."version" desc limit 1)');
  expect(text).not.toContain('join "cad_file_versions"');
});
