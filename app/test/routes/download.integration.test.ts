import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { eventLogs, quoteParts } from "~/lib/db/schema";
import * as download from "~/routes/_protected.download.$";
import { mockServices } from "~/test/mocks/server";
import { callLoader, seedStaff } from "~/test/route-harness";
import { fetchSigned, readZip, routeRecords, storeText, unique } from "~/test/route-records";

mockServices();
const records = routeRecords();
beforeAll(seedStaff);
afterAll(records.cleanup);

const get = (path: string, as: "admin" | "dev" | "user" = "user") =>
  callLoader(download.loader, `/download/${path}`, { as, params: { "*": path.split("?")[0] } });

const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer());

/** The server turns an uncaught error into a 500 page; the status is what the browser sees. */
const statusOf = (path: string) => get(path).then((response) => response.status, () => 500);

describe("attachment download", () => {
  it("returns exactly the requested file, as a download with its original name", async () => {
    await records.attachment({ text: "someone else's file", fileName: "other.txt" });
    const file = await records.attachment({ text: "the right file", fileName: "Rev B drawing.pdf", contentType: "application/pdf" });

    const response = await get(`attachment/${file.id}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("the right file");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="Rev B drawing.pdf"');
    expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(response.headers.get("Content-Length")).toBe("14");
    expect(response.headers.get("Cache-Control")).toContain("private");
  });

  it("keeps binary content intact", async () => {
    const file = await records.attachment({ s3Key: `route-records/${randomUUID()}/x.bin` });
    const content = Buffer.from([0, 255, 254, 13, 10, 0, 128]);
    const { uploadFile } = await import("~/lib/s3.server");
    await uploadFile({ key: file.s3Key, buffer: content, contentType: "application/octet-stream", fileName: "x.bin" });
    expect((await bytes(await get(`attachment/${file.id}`))).equals(content)).toBe(true);
  });

  it("shows a PDF in the browser with its real type when asked for inline", async () => {
    const file = await records.attachment({ text: "%PDF", fileName: "po.pdf", contentType: "application/pdf" });
    const response = await get(`attachment/${file.id}?inline`);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Disposition")).toBe('inline; filename="po.pdf"');
  });

  it("escapes quotes and backslashes so a file name cannot add header parameters", async () => {
    const file = await records.attachment({ text: "x", fileName: 'a"; filename="evil.exe\\' });
    const response = await get(`attachment/${file.id}`);
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="a\\"; filename=\\"evil.exe\\\\"',
    );
  });

  it("answers 404 for an attachment that does not exist", async () => {
    expect(await statusOf(`attachment/${randomUUID()}`)).toBe(404);
  });

  it.each(["", "/", "secrets/x", "../attachment/x", "constructor/x"])(
    "refuses the unknown download type in %j",
    async (path) => {
      expect((await get(path)).status).toBe(400);
    },
  );

  it("needs an id", async () => {
    expect((await get("attachment/")).status).toBe(400);
  });

  it("does not treat the path after the type as a storage key", async () => {
    const key = await storeText(`route-records/${randomUUID()}/secret.txt`, "secret");
    for (const path of [`attachment/${key}`, `attachment/../../${key}`, `part/${key}`, `quote-part/${key}`]) {
      expect(await statusOf(path), path).toBeGreaterThanOrEqual(400);
    }
  });

  it("answers 404 for a malformed attachment id", async () => {
    expect(await statusOf("attachment/not-a-uuid")).toBe(404);
  });

  it("answers 404 for an attachment whose stored file is gone", async () => {
    const file = await records.attachment();
    expect(await statusOf(`attachment/${file.id}`)).toBe(404);
  });

  // U+202F is what macOS puts before "PM" in every screenshot name.
  it.each(["Screenshot 2026-01-05 at 3.45.12\u202fPM.png", "図面.pdf", "Bracket – Rev B.pdf"])(
    "downloads a file named %j under that name",
    async (fileName) => {
      const file = await records.attachment({ text: "content", fileName });
      expect(await statusOf(`attachment/${file.id}`)).toBe(200);
      const disposition = (await get(`attachment/${file.id}`)).headers.get("Content-Disposition")!;
      expect(decodeURIComponent(disposition.split("filename*=UTF-8''")[1])).toBe(fileName);
    },
  );

  it.each([
    ["quote.html", "text/html"],
    ["logo.svg", "image/svg+xml"],
  ])("never runs an uploaded %s as a page on the app's own origin", async (fileName, contentType) => {
    const file = await records.attachment({ text: "<script>1</script>", fileName, contentType });
    const response = await get(`attachment/${file.id}?inline`);
    const sandboxed = /sandbox/.test(response.headers.get("Content-Security-Policy") ?? "");
    const inert = !/html|svg|xml/.test(response.headers.get("Content-Type") ?? "");
    const forced = /^attachment/.test(response.headers.get("Content-Disposition") ?? "");
    expect(sandboxed || inert || forced).toBe(true);
  });
});

describe("opening an attachment inline", () => {
  const open = async (fileName: string, contentType: string) => {
    const file = await records.attachment({ text: "x", fileName, contentType });
    const { headers } = await get(`attachment/${file.id}?inline`);
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    return [headers.get("Content-Type"), headers.get("Content-Disposition")!.split(";")[0]];
  };

  it.each([
    ["photo.JPG", "image/jpeg", "image/jpeg"],
    ["po.pdf", "application/octet-stream", "application/pdf"],
    ["notes.txt", "text/plain; charset=utf-8", "text/plain"],
    ["really-a-page.pdf", "text/html", "application/pdf"],
  ])("shows %s, stored as %s, as %s", async (fileName, stored, type) => {
    expect(await open(fileName, stored)).toEqual([type, "inline"]);
  });

  it.each([
    ["page.html", "text/html"],
    ["page.xhtml", "application/xhtml+xml"],
    ["data.xml", "text/xml"],
    ["script.js", "text/javascript"],
    ["unknown", "constructor"],
  ])("only downloads %s, stored as %s", async (fileName, stored) => {
    expect(await open(fileName, stored)).toEqual(["application/octet-stream", "attachment"]);
  });

  it("keeps the type of an SVG, which the image viewer needs, but never as a page", async () => {
    expect(await open("logo.svg", "image/svg+xml")).toEqual(["image/svg+xml", "attachment"]);
  });
});

describe("part CAD download", () => {
  it("downloads a customer part's own CAD file under its stored name", async () => {
    const { id } = await records.customer();
    const partFileUrl = await storeText(`parts/${randomUUID()}/source/v1/bracket.step`, "ISO-10303", "bracket.step");
    const part = await records.part(id, { partFileUrl });
    const response = await get(`part/${part.id}`);
    expect(await response.text()).toBe("ISO-10303");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="bracket.step"');
  });

  it("downloads a quote part made from a drawing under the name it was uploaded with", async () => {
    const quote = await records.quote((await records.customer()).id);
    const part = await records.quotePart(quote.id);
    const drawing = await records.attachment({ text: "sheet", fileName: "Front view.pdf", quotePartId: part.id });
    await db.update(quoteParts).set({ partFileUrl: drawing.s3Key }).where(eq(quoteParts.id, part.id));
    const response = await get(`quote-part/${part.id}`);
    expect(await response.text()).toBe("sheet");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="Front view.pdf"');
  });

  it("downloads a quote part's CAD file, not its drawing", async () => {
    const { id } = await records.customer();
    const quote = await records.quote(id);
    const partFileUrl = await storeText(`quote-parts/${randomUUID()}/source/gear.step`, "gear cad", "gear.step");
    const part = await records.quotePart(quote.id, { partFileUrl });
    await records.attachment({ text: "gear drawing", fileName: "gear.pdf", quotePartId: part.id });
    const response = await get(`quote-part/${part.id}`);
    expect(await response.text()).toBe("gear cad");
    expect(response.headers.get("Content-Disposition")).toContain("gear.step");
  });

  it("answers 404 for a missing part and for a part with no file", async () => {
    const { id } = await records.customer();
    const quote = await records.quote(id);
    const part = await records.part(id);
    const quotePart = await records.quotePart(quote.id);
    for (const path of [
      `part/${randomUUID()}`, `part/${part.id}`, `part/nope`,
      `quote-part/${randomUUID()}`, `quote-part/${quotePart.id}`, `quote-part/nope`,
    ]) {
      expect(await statusOf(path), path).toBe(404);
    }
  });
});

describe("mesh link", () => {
  it("signs a link to the part's mesh, whether stored as a key or a full URL", async () => {
    const { id } = await records.customer();
    const partId = randomUUID();
    const key = await storeText(`parts/${partId}/mesh/bracket.glb`, "glTF");
    for (const partMeshUrl of [key, `${process.env.S3_ENDPOINT}/rfq-contract/${key}`]) {
      const part = await records.part(id, { partMeshUrl });
      const { url } = await (await get(`mesh/${part.id}`)).json();
      expect(await fetchSigned(url)).toBe("glTF");
    }
  });

  it("answers 404 when the part or its mesh does not exist", async () => {
    const { id } = await records.customer();
    const part = await records.part(id);
    expect((await get(`mesh/${part.id}`)).status).toBe(404);
    expect((await get(`mesh/${randomUUID()}`)).status).toBe(404);
  });
});

describe("quote file bundle", () => {
  async function quoteWithParts(...names: string[]) {
    const { id } = await records.customer();
    const quote = await records.quote(id);
    const parts = [];
    for (const partName of names) {
      const partFileUrl = await storeText(`quote-parts/${randomUUID()}/source/file.step`, `cad of ${partName} ${parts.length}`);
      parts.push(await records.quotePart(quote.id, { partName, partFileUrl }));
    }
    return { quote, parts };
  }

  const zipOf = async (quoteId: number) => {
    const response = await get(`quote/${quoteId}`);
    return { response, entries: readZip(await bytes(response)) };
  };

  it("zips each part's CAD file and drawings into its own folder", async () => {
    const { quote, parts } = await quoteWithParts("Bracket", "Shaft");
    await records.attachment({ text: "bracket drawing", fileName: "rev-b.pdf", quotePartId: parts[0].id });
    const { response, entries } = await zipOf(quote.id);
    expect(response.headers.get("Content-Type")).toBe("application/zip");
    expect(response.headers.get("Content-Disposition")).toBe(`attachment; filename="Quote-${quote.quoteNumber}-Files.zip"`);
    expect(entries.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "Bracket/Bracket.step", text: "cad of Bracket 0" },
      { name: "Bracket/drawings/rev-b.pdf", text: "bracket drawing" },
      { name: "Shaft/Shaft.step", text: "cad of Shaft 1" },
    ]);
  });

  it("leaves out archived parts, other quotes' parts and the placeholder model", async () => {
    await quoteWithParts("Unrelated");
    const { quote } = await quoteWithParts("Kept");
    const partFileUrl = await storeText(`quote-parts/${randomUUID()}/source/no.step`, "no");
    await records.quotePart(quote.id, { partName: "Archived", partFileUrl, isArchived: true });
    await records.quotePart(quote.id, { partName: "Placeholder", partFileUrl, specifications: { usesPlaceholderCad: true } });
    expect((await zipOf(quote.id)).entries.map((entry) => entry.name)).toEqual(["Kept/Kept.step"]);
  });

  it("refuses a quote id that is not a number", async () => {
    expect((await get("quote/abc")).status).toBe(400);
  });

  it("answers 404 for a quote that does not exist", async () => {
    expect(await statusOf("quote/2000000000")).toBe(404);
  });

  it("says there is nothing to download for a quote with no parts", async () => {
    const { quote } = await quoteWithParts();
    expect(await statusOf(`quote/${quote.id}`)).toBeLessThan(500);
  });

  it("keeps two parts with the same name apart", async () => {
    const { quote } = await quoteWithParts("Bracket", "Bracket");
    const names = (await zipOf(quote.id)).entries.map((entry) => entry.name);
    expect(new Set(names).size).toBe(2);
  });

  it("keeps every file inside the folder the bundle is extracted to, whatever a drawing is called", async () => {
    const { quote, parts } = await quoteWithParts("Bracket");
    await records.attachment({ text: "x", fileName: "../../../.bashrc", quotePartId: parts[0].id });
    const { entries } = await zipOf(quote.id);
    expect(entries).toHaveLength(2);
    expect(entries.filter((entry) => entry.name.split("/").includes(".."))).toEqual([]);
  });

  it("names a CAD file that is gone from storage in the bundle", async () => {
    const { id } = await records.customer();
    const quote = await records.quote(id);
    await records.quotePart(quote.id, { partName: "Lost", partFileUrl: `quote-parts/${randomUUID()}/source/lost.step` });
    const response = await get(`quote/${quote.id}`);
    const mentioned = response.status === 200 && readZip(await bytes(response)).length > 0;
    expect(response.status >= 400 || mentioned).toBe(true);
  });
});

describe("quote file bundle with files gone", () => {
  it("lists what is missing next to the files that are there", async () => {
    const quote = await records.quote((await records.customer()).id);
    await records.quotePart(quote.id, { partName: "Kept", partFileUrl: await storeText(`quote-parts/${randomUUID()}/source/a.step`, "cad") });
    await records.quotePart(quote.id, { partName: "Lost", partFileUrl: `quote-parts/${randomUUID()}/source/lost.step` });
    const entries = readZip(await bytes(await get(`quote/${quote.id}`)));
    expect(entries.map((entry) => entry.name).sort()).toEqual(["Kept/Kept.step", "MISSING FILES.txt"]);
    expect(entries.find((entry) => entry.name === "MISSING FILES.txt")!.text).toContain("Lost/Lost.step");
  });

  it("gives no bundle at all when storage does not answer", async () => {
    const quote = await records.quote((await records.customer()).id);
    await records.quotePart(quote.id, { partFileUrl: await storeText(`quote-parts/${randomUUID()}/source/a.step`, "cad") });
    const send = vi.spyOn(S3Client.prototype, "send").mockRejectedValue(new Error("ECONNREFUSED") as never);
    const response = await get(`quote/${quote.id}`);
    send.mockRestore();
    expect(response.status).toBe(502);
    expect(await response.text()).toMatch(/Try again/);
  });

  it("keeps two drawings with the same name apart", async () => {
    const quote = await records.quote((await records.customer()).id);
    const part = await records.quotePart(quote.id, { partName: "Plate" });
    for (const fileName of ["Front.pdf", "front.pdf"]) await records.attachment({ text: fileName, fileName, quotePartId: part.id });
    const names = readZip(await bytes(await get(`quote/${quote.id}`))).map((entry) => entry.name.toLowerCase()).sort();
    expect(names).toEqual(["plate/drawings/front (2).pdf", "plate/drawings/front.pdf"]);
  });
});

describe("bulk export", () => {
  it("exports only the chosen customers as CSV, quoting commas and quotes in names", async () => {
    const name = `Smith, "Jo" ${unique("x")}`;
    const chosen = await records.customer({ name, email: "jo@smith.example", paymentTerms: "Net 30" });
    const other = await records.customer();
    const response = await get(`export-customers?ids=${chosen.id},not-an-id&format=csv`, "admin");
    const csv = await response.text();
    expect(response.headers.get("Content-Type")).toBe("text/csv");
    expect(response.headers.get("Content-Disposition")).toMatch(/^attachment; filename="customers-export-\d{4}-\d\d-\d\d\.csv"$/);
    expect(csv.split("\n")).toHaveLength(2);
    expect(csv).toContain(name.replace(/"/g, '""'));
    expect(csv).toContain("jo@smith.example");
    expect(csv).not.toContain(other.displayName);
  });

  it("exports vendors as JSON with their vendor-only fields and records who exported", async () => {
    const vendor = await records.vendor({ notes: "Anodizing only", discordId: "shop#1" });
    const response = await get(`export-vendors?ids=${vendor.id}&format=json`, "dev");
    const body = await response.json();
    expect(JSON.stringify(body)).toContain("Anodizing only");
    expect(JSON.stringify(body)).not.toContain(vendor.id);
    const [event] = await db
      .select()
      .from(eventLogs)
      .where(and(eq(eventLogs.eventType, "bulk_export_started"), sql`${eventLogs.metadata}->'ids' ? ${vendor.id}`));
    expect(event.userEmail).toBe("dev@staff.example");
  });

  it("offers an import template", async () => {
    for (const type of ["customers", "vendors"]) {
      const response = await get(`export-${type}?ids=template&format=csv`, "admin");
      expect(response.headers.get("Content-Disposition")).toContain(`${type}-template.csv`);
      const header = await response.text();
      expect(header).toMatch(/^displayName,/);
      expect(header.includes("discordId")).toBe(type === "vendors");
    }
  });

  it.each([
    ["customers", "json", "application/json"], ["customers", "csv", "text/csv"],
    ["vendors", "json", "application/json"], ["vendors", "csv", "text/csv"],
  ] as const)("exports %s as %s under a dated name and logs what left the building", async (type, format, contentType) => {
    const account = type === "customers" ? await records.customer() : await records.vendor();
    const response = await get(`export-${type}?ids=${account.id}&format=${format}`, "admin");
    expect(response.headers.get("Content-Type")).toBe(contentType);
    expect(response.headers.get("Content-Disposition")).toMatch(
      new RegExp(`filename="${type}-export-\\d{4}-\\d\\d-\\d\\d\\.${format}"$`),
    );
    const body = await response.text();
    expect(body).toContain(account.displayName);
    expect(body.startsWith("{") || body.startsWith("[")).toBe(format === "json");
    const [event] = await db.select().from(eventLogs)
      .where(and(eq(eventLogs.eventType, "bulk_export_started"), sql`${eventLogs.metadata}->'ids' ? ${account.id}`));
    expect(event).toMatchObject({ userEmail: "admin@staff.example", metadata: { entityType: type, format, count: 1, ids: [account.id] } });
  });

  it.each(["customers", "vendors"])("answers 404 and logs the failure when none of the chosen %s exist", async (type) => {
    const id = randomUUID();
    expect((await get(`export-${type}?ids=${id}`, "admin")).status).toBe(404);
    const [event] = await db.select().from(eventLogs)
      .where(and(eq(eventLogs.eventType, "bulk_export_error"), sql`${eventLogs.metadata}->'ids' ? ${id}`));
    expect(event).toMatchObject({ metadata: { entityType: type, ids: [id] } });
  });

  it("never exports a vendor through the customer export", async () => {
    const vendor = await records.vendor();
    expect((await get(`export-customers?ids=${vendor.id}`, "admin")).status).toBe(404);
  });

  it("is closed to regular users", async () => {
    const customer = await records.customer();
    expect((await get(`export-customers?ids=${customer.id}`, "user")).status).toBe(403);
    expect((await get("export-vendors?ids=template", "user")).status).toBe(403);
  });

  it.each(["export-customers", "export-customers?ids=1,2", "export-vendors?ids=template&format=json", "export-vendors?ids=00000000-0000-4000-8000-00000000dead&format=xml"])(
    "refuses %s",
    async (path) => {
      expect((await get(path, "admin")).status).toBe(400);
    },
  );
});
