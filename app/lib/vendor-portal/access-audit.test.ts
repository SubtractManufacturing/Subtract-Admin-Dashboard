import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { portalAccessLogs } from "~/lib/db/schema";
import { downloadFromS3 } from "~/lib/s3.server";
import { loader as serve } from "~/routes/v.$accountId.jobs.$orderNumber_.files.$fileId";
import { loader as packet } from "~/routes/v.$accountId.jobs.$orderNumber_.packet";
import { withPortalDatabase } from "~/lib/portal/db.server";
import { testUuid } from "~/test/ids";
import { logPortalAccess } from "./access-audit.server";
import { readJobFile } from "./files.server";

// Exercise the real Drizzle selections, authorization, responses and ZIP writer
// with in-memory query results and storage.
const { query, insert, values, loadJobs } = vi.hoisted(() => {
  const values = vi.fn();
  return {
    query: vi.fn(),
    insert: vi.fn(() => ({ values })),
    values,
    loadJobs: vi.fn(),
  };
});
vi.mock("~/lib/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return { db: Object.assign(drizzle(query), { insert }) };
});
vi.mock("~/lib/s3.server", () => ({
  downloadFromS3: vi.fn(async () => Buffer.from("bytes")),
}));
vi.mock("~/lib/portal/db.server", () => ({ withPortalDatabase: vi.fn() }));
vi.mock("./gate.server", () => ({
  requireVendorPortal: async () => ({
    actor,
    headers: new Headers(),
  }),
  notFound: () => {
    throw new Response(null, { status: 404 });
  },
}));
vi.mock("./jobs.server", async (original) => ({
  ...(await original<typeof import("./jobs.server")>()),
  loadJobs,
}));

const actor = {
  kind: "vendor",
  source: "staff",
  userId: "dev",
  email: "dev@example.org",
  vendorAccountId: testUuid(1),
} as const;
const orderNumber = "SO-42";
const id = testUuid(2);
const cad = "cad-" + id;
const order = [orderNumber, "Pending", actor.vendorAccountId, false];
const assigned = [...order, 42];
const current = [...order, 7, "private/cad?token=secret", "plate.step"];
const args = (fileId = cad, view = false) => ({
  request: new Request(
    "https://example.org/?source=portal&userId=spoof&view=" + Number(view),
  ),
  params: { orderNumber, fileId, accountId: testUuid(9) },
  context: {},
});
function rows(...rows: unknown[][]) {
  query.mockResolvedValueOnce({ rows });
}
/** A file that is still there when it is looked up again before sending. */
function available(...row: unknown[]) {
  rows(row);
  rows(row);
}
const document = [
  id,
  "private/po",
  "PO.pdf",
  "application/pdf",
  "purchase_order",
  null,
];
function documentRows(file: unknown[] | null, job = assigned) {
  rows(job);
  rows(...(file ? [file] : []));
  rows();
}

beforeEach(() => {
  vi.clearAllMocks();
  query.mockReset();
  loadJobs
    .mockReset()
    .mockResolvedValue([{ parts: [{ name: "Plate", files: [{ id: cad }] }] }]);
});
it("uses the authenticated Dev and current CAD version even with a forged preview flag", async () => {
  available(...current);
  const response = await serve(args(cad, true));
  expect(await response.text()).toBe("bytes");
  expect(response.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  expect(query.mock.calls[0][0]).toContain('"is_current_version"');
  expect(insert).toHaveBeenCalledExactlyOnceWith(portalAccessLogs);
  expect(values).toHaveBeenCalledExactlyOnceWith({
    userId: "dev",
    accountId: actor.vendorAccountId,
    source: "staff",
    orderNumber,
    action: "download",
    fileName: "plate.step",
    details: [{ id: cad, name: "plate.step", version: 7 }],
  });
});

it("resolves CAD on every request and keeps the earlier version in history", async () => {
  available(...current);
  await serve(args());
  available(...order, 8, "private/revised", "plate.step");
  await serve(args());
  expect(downloadFromS3).toHaveBeenLastCalledWith("private/revised");
  expect(values.mock.calls.map(([row]) => row.details[0].version)).toEqual([
    7, 8,
  ]);
});

it.each([
  ["drawing", true, "preview"],
  ["drawing", false, "download"],
  ["mesh", false, "preview"],
  ["document", true, "preview"],
  ["document", false, "download"],
] as const)("classifies %s with view=%s as %s", async (kind, view, action) => {
  if (kind === "document") {
    documentRows(document);
    documentRows(document);
  } else {
    available(
      ...(kind === "drawing"
        ? [...order, 3, "private/drawing", "plate.pdf"]
        : [...order, null, "private/model.glb", null]),
    );
  }
  const fileId = kind + "-" + id;
  const response = await serve(args(fileId, view));
  // Download links have no download attribute, so this header makes them save.
  if (action === "download")
    expect(response.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  expect(values).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      action,
      details: [
        expect.objectContaining({
          id: fileId,
          ...(kind === "drawing" ? { version: 3 } : {}),
        }),
      ],
    }),
  );
  expect(JSON.stringify(values.mock.calls)).not.toContain("private");
});

it("skips thumbnails, internal reads, denied files and failed storage reads", async () => {
  for (const kind of ["thumbnail", "drawing-thumbnail"]) {
    available(...order, null, "private/thumb.png", null);
    await serve(args(kind + "-" + id));
  }
  rows(current);
  await readJobFile(actor, new Headers(), orderNumber, cad);
  rows([
    orderNumber,
    "Pending",
    testUuid(9),
    false,
    8,
    "private/other",
    "other.step",
  ]);
  await expect(serve(args())).rejects.toMatchObject({ status: 404 });
  rows(current);
  vi.mocked(downloadFromS3).mockRejectedValueOnce(new Error("storage"));
  await expect(serve(args())).rejects.toMatchObject({ status: 502 });
  expect(insert).not.toHaveBeenCalled();
});

it("records a single manifest for the actual ZIP and nothing if access is lost before issuance", async () => {
  for (const allowed of [false, true]) {
    rows(assigned);
    rows(current);
    rows([{ publishedAttachmentIds: [id] }, "posted_to_job_board"]);
    rows([
      id,
      "private/extra",
      "https://storage/extra.pdf?token=secret",
      "application/pdf",
    ]);
    rows(...(allowed ? [assigned] : []));
    rows([...order, id, 7, "private/cad?token=secret", null, null]);
    rows();
    rows([{ publishedAttachmentIds: [id] }, "posted_to_job_board"]);
    rows([
      id,
      "private/extra",
      "https://storage/extra.pdf?token=secret",
      "application/pdf",
    ]);
    if (!allowed) {
      await expect(packet(args())).rejects.toMatchObject({ status: 404 });
      expect(insert).not.toHaveBeenCalled();
      query.mockReset();
      continue;
    }
    const response = await packet(args());
    expect(response.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    expect(JSON.stringify(values.mock.calls)).not.toMatch(/private|secret/);
    const zip = unzipSync(new Uint8Array(await response.arrayBuffer()));
    expect(Object.keys(zip)).toHaveLength(4);
    expect(values).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: "packet",
        fileName: "Job-SO-42.zip",
        details: [
          { id: cad, name: "plate.step", version: 7 },
          { id: "document-" + id, name: "document-" + id },
          { id: "README.md", name: "README.md" },
          { id: "job.json", name: "job.json" },
        ],
      }),
    );
  }
});

it("keeps the response and redacts driver errors when the insert fails", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    available(...current);
    values.mockRejectedValueOnce(new Error("private query parameters"));
    expect(await (await serve(args())).text()).toBe("bytes");
    expect(error).toHaveBeenCalledExactlyOnceWith(
      "Could not record portal file access",
    );
  } finally {
    error.mockRestore();
  }
});

it("does not release a portal file when access can't be confirmed", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const log = () =>
    logPortalAccess(
      { actor: { ...actor, source: "portal" }, headers: new Headers() },
      orderNumber,
      "download",
      [{ id: cad, name: "plate.step" }],
      async () => {},
    );
  try {
    vi.mocked(withPortalDatabase).mockRejectedValueOnce(new Error("database"));
    await expect(log()).rejects.toThrow("database");
    // Once access is confirmed, only the log is lost.
    vi.mocked(withPortalDatabase).mockImplementationOnce(
      async (_userId, _accountId, work) => work(),
    );
    values.mockRejectedValueOnce(new Error("insert"));
    await expect(log()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
  } finally {
    error.mockRestore();
  }
});

describe("when a file is withdrawn while it is being read", () => {
  const other = [orderNumber, "Pending", testUuid(9), false];
  const lookups = {
    cad: [7, "private/a", "plate.step"],
    mesh: [null, "private/a.glb", null],
    drawing: [3, "private/a", "plate.pdf"],
    thumbnail: [null, "private/a.png", null],
    "drawing-thumbnail": [null, "private/a.png", null],
  };
  const replaced = { mesh: "private/b.glb", cad: "private/b" };

  it.each(Object.entries(lookups))("refuses a %s", async (kind, file) => {
    const key = replaced[kind as keyof typeof replaced] ?? "private/b.png";
    for (const later of [
      [],
      [[...other, ...file]],
      [[...order, file[0], key, file[2]]],
      [[...order, 9, file[1], file[2]]],
    ]) {
      rows([...order, ...file]);
      rows(...later);
      await expect(serve(args(kind + "-" + id))).rejects.toMatchObject({
        status: 404,
      });
    }
    expect(downloadFromS3).toHaveBeenCalledTimes(4);
    expect(insert).not.toHaveBeenCalled();
  });

  it("refuses a document", async () => {
    const attempts = [
      () => documentRows(null),
      () => documentRows(document, [...other, 42]),
      () => documentRows([id, "private/new", ...document.slice(2)]),
    ];
    for (const later of attempts) {
      documentRows(document);
      later();
      await expect(serve(args("document-" + id))).rejects.toMatchObject({
        status: 404,
      });
      query.mockReset();
    }
    expect(downloadFromS3).toHaveBeenCalledTimes(3);
    expect(insert).not.toHaveBeenCalled();
  });

  describe("in a ZIP", () => {
    const drawing = "drawing-" + testUuid(3);
    const mesh = "mesh-" + id;
    const thumbnail = "thumbnail-" + id;
    const receipt = [{ publishedAttachmentIds: [id] }, "posted_to_job_board"];
    const extra = [id, "private/extra", "extra.pdf", "application/pdf"];
    const part = [id, 7, "private/cad", "private/a.glb", "private/a.png"];
    const drawn = [testUuid(3), 3, "private/drawing"];
    type Rows = unknown[][];

    // Its own temp folder, so anything left behind is from this ZIP.
    let folder: string;
    beforeEach(async () => {
      folder = await mkdtemp(join(tmpdir(), "packet-test-"));
      for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, folder);
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    });

    /** Builds a ZIP of every kind of file, then answers the final check. */
    function build({
      parts = [part],
      drawings = [drawn],
      extras = [extra],
    }: {
      parts?: Rows;
      drawings?: Rows;
      extras?: Rows;
    }) {
      loadJobs.mockResolvedValueOnce([
        {
          parts: [
            {
              name: "Plate",
              files: [{ id: cad }, { id: drawing }],
              mesh: { id: mesh },
              thumbnailId: thumbnail,
            },
          ],
        },
      ]);
      rows(assigned);
      rows([...order, 7, "private/cad", "plate.step"]);
      rows([...order, 3, "private/drawing", "plate.pdf"]);
      rows([...order, null, "private/a.glb", null]);
      rows([...order, null, "private/a.png", null]);
      rows(receipt);
      rows(extra);
      rows(assigned);
      rows(...parts.map((row) => [...order, ...row]));
      rows(...drawings.map((row) => [...order, ...row]));
      rows(receipt);
      rows(...extras);
      return packet(args());
    }

    it("sends unchanged files after two lookups for all of them", async () => {
      // The part is on two lines and an older CAD row is still marked current.
      const response = await build({
        parts: [part, part, [id, 6, "private/old", null, null]],
        drawings: [drawn, drawn],
      });
      const zip = unzipSync(new Uint8Array(await response.arrayBuffer()));
      expect(Object.keys(zip)).toHaveLength(7);
      expect(query).toHaveBeenCalledTimes(12);
      await vi.waitFor(async () => expect(await readdir(folder)).toEqual([]));
      expect(values).toHaveBeenCalledOnce();
      expect(JSON.stringify(values.mock.calls)).not.toContain("private");
    });

    const revised = (at: number, value: unknown) => ({
      parts: [part.map((old, index) => (index === at ? value : old))],
    });
    it.each<[string, Parameters<typeof build>[0]]>([
      ["CAD object", revised(2, "private/new")],
      ["CAD version", revised(1, 8)],
      [
        "newer CAD row",
        { parts: [[id, 8, "private/new", ...part.slice(3)], part] },
      ],
      ["mesh", revised(3, "private/new.glb")],
      ["thumbnail", revised(4, "private/new.png")],
      ["drawing object", { drawings: [[testUuid(3), 3, "private/new"]] }],
      ["drawing version", { drawings: [[testUuid(3), 4, "private/drawing"]] }],
      [
        "published attachment",
        { extras: [[id, "private/new", ...extra.slice(2)]] },
      ],
      ["part removed", { parts: [], drawings: [] }],
      ["drawing removed", { drawings: [] }],
      ["attachment removed", { extras: [] }],
    ])("refuses and cleans up when it changes: %s", async (_name, change) => {
      const refused: Response = await build(change).then(
        () => expect.unreachable(),
        (error) => error,
      );
      expect(refused.status).toBe(404);
      expect(await refused.text()).toBe("");
      expect(downloadFromS3).toHaveBeenCalledTimes(5);
      expect(insert).not.toHaveBeenCalled();
      expect(await readdir(folder)).toEqual([]);
    });
  });
});
