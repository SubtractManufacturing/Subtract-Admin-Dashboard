import { http, HttpResponse, delay } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { CONVERSION_TEST_URL } from "~/test/mocks/handlers";
import { mockServices } from "~/test/mocks/server";

import { clearEnvCache } from "./env.server";

type Service = typeof import("./conversion-service.server");

const services = mockServices();
let service: Service;

async function load(url: string | undefined): Promise<Service> {
  vi.resetModules();
  vi.stubEnv("CONVERSION_API_URL", url);
  vi.stubEnv("CONVERSION_POLLING_INTERVAL", "1");
  clearEnvCache();
  return import("./conversion-service.server");
}

beforeAll(async () => {
  service = await load(CONVERSION_TEST_URL);
});
afterEach(() => vi.useRealTimers());
afterAll(() => {
  vi.unstubAllEnvs();
  clearEnvCache();
});

const OUTAGES: Array<[string, () => Response]> = [
  ["is unreachable", () => HttpResponse.error()],
  ["answers 500", () => new HttpResponse("kernel crashed", { status: 500 })],
  ["answers a proxy error page", () => HttpResponse.html("<h1>502 Bad Gateway</h1>")],
];

describe("submitting a file", () => {
  it("sends the file with its name and the chosen options", async () => {
    const job = await service.submitConversion(Buffer.from("ISO-10303-21;"), "bracket.step", {
      output_format: "glb",
      deflection: 0.1,
      angular_deflection: 0.5,
      async_processing: true,
    });
    expect(job).toMatchObject({ status: "pending", job_id: expect.stringMatching(/^job_/) });
    const [call] = services.calls("conversion", "convert");
    expect(call.body).toEqual({ file: { file: "bracket.step", size: 13 } });
    expect(Object.fromEntries(new URL(call.url).searchParams)).toEqual({
      output_format: "glb",
      deflection: "0.1",
      angular_deflection: "0.5",
      async_processing: "true",
    });
  });

  it("keeps a zero deflection and leaves unset options to the service", async () => {
    await service.submitConversion(new Blob(["x"]), "a.stp", { deflection: 0 });
    await service.submitConversion(new File(["x"], "own-name.igs"), "ignored.igs");
    const [first, second] = services.calls("conversion", "convert");
    expect(new URL(first.url).search).toBe("?deflection=0");
    expect(new URL(second.url).search).toBe("");
    expect(second.body).toMatchObject({ file: { file: "own-name.igs" } });
  });

  it.each(OUTAGES)("answers null when the service %s", async (_name, answer) => {
    services.use(http.post(`${CONVERSION_TEST_URL}/convert`, answer));
    expect(await service.submitConversion(Buffer.from("x"), "a.step")).toBeNull();
  });

  it.fails("BUG: a service that accepts the file but never answers holds the job forever; CONVERSION_API_TIMEOUT is ignored", async () => {
    services.use(http.post(`${CONVERSION_TEST_URL}/convert`, async () => {
      await delay("infinite");
      return HttpResponse.json({});
    }));
    vi.useFakeTimers();
    let result: unknown = "still waiting";
    void service.submitConversion(Buffer.from("x"), "a.step").then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(10 * 60_000); // The default timeout is one minute.
    expect(result).toBeNull();
  });

  it.fails("BUG: an answer without a job id counts as an accepted job", async () => {
    services.use(http.post(`${CONVERSION_TEST_URL}/convert`, () => HttpResponse.json({ detail: "queue full" })));
    expect(await service.submitConversion(Buffer.from("x"), "a.step")).toBeNull();
  });
});

describe("waiting for the result", () => {
  const statuses = (...answers: Array<Record<string, unknown>>) => {
    let calls = 0;
    services.use(
      http.get(`${CONVERSION_TEST_URL}/status/:id`, ({ params }) =>
        HttpResponse.json({ job_id: params.id, ...answers[Math.min(calls++, answers.length - 1)] }),
      ),
    );
    return () => calls;
  };

  it("asks again until the job is done", async () => {
    const calls = statuses({ status: "pending" }, { status: "in_progress" }, { status: "completed" });
    expect(await service.pollForCompletion("job-1")).toMatchObject({ job_id: "job-1", status: "completed" });
    expect(calls()).toBe(3);
  });

  it("returns a failed job with its reason", async () => {
    statuses({ status: "failed", error: "Invalid STEP header" });
    expect(await service.pollForCompletion("job-1")).toMatchObject({
      status: "failed",
      error: "Invalid STEP header",
    });
  });

  it("gives up after the allowed number of checks", async () => {
    const calls = statuses({ status: "in_progress" });
    expect(await service.pollForCompletion("job-1", 4)).toBeNull();
    expect(calls()).toBe(4);
  });

  it.each(OUTAGES)("answers null when the service %s", async (_name, answer) => {
    services.use(http.get(`${CONVERSION_TEST_URL}/status/:id`, answer));
    expect(await service.pollForCompletion("job-1")).toBeNull();
  });
});

describe("downloading the mesh", () => {
  const download = (disposition: string | null, body = "glTF") =>
    services.use(
      http.get(`${CONVERSION_TEST_URL}/download/:id`, () =>
        HttpResponse.arrayBuffer(new TextEncoder().encode(body).buffer, {
          headers: disposition ? { "content-disposition": disposition } : {},
        }),
      ),
    );

  it.each([
    ['attachment; filename="bracket rev 2.glb"', "bracket rev 2.glb"],
    ["attachment; filename=bracket.glb", "bracket.glb"],
    ["attachment; filename=bracket.glb; size=12", "bracket.glb"],
    ["attachment", "converted_mesh.glb"],
    [null, "converted_mesh.glb"],
  ])("reads the file name from %j", async (disposition, filename) => {
    download(disposition);
    const result = await service.downloadConversionResult("job-1");
    expect(result?.filename).toBe(filename);
    expect(result?.buffer.toString()).toBe("glTF");
  });

  it.each(OUTAGES.slice(0, 2))("answers null when the service %s", async (_name, answer) => {
    services.use(http.get(`${CONVERSION_TEST_URL}/download/:id`, answer));
    expect(await service.downloadConversionResult("job-1")).toBeNull();
  });
});

describe("service checks", () => {
  it("reports health and formats", async () => {
    expect(await service.checkConversionHealth()).toBe(true);
    expect((await service.getSupportedFormats())?.input_formats).toContain("step");
  });

  it.each(OUTAGES)("reports no formats when the service %s", async (_name, answer) => {
    services.use(http.get(`${CONVERSION_TEST_URL}/formats`, answer));
    expect(await service.getSupportedFormats()).toBeNull();
  });

  it.each(OUTAGES.slice(0, 2))("reports unhealthy when the service %s", async (_name, answer) => {
    services.use(http.get(`${CONVERSION_TEST_URL}/health`, answer));
    expect(await service.checkConversionHealth()).toBe(false);
  });

  it("does nothing at all when no service is configured", async () => {
    const off = await load("");
    expect(off.isConversionEnabled()).toBe(false);
    expect(await off.checkConversionHealth()).toBe(false);
    expect(await off.getSupportedFormats()).toBeNull();
    expect(await off.submitConversion(Buffer.from("x"), "a.step")).toBeNull();
    expect(await off.checkConversionStatus("job-1")).toBeNull();
    expect(await off.downloadConversionResult("job-1")).toBeNull();
    expect(await off.pollForCompletion("job-1")).toBeNull();
    expect(services.calls()).toHaveLength(0);
  });
});

describe("choosing what to convert", () => {
  it.each([
    ["Bracket.STEP", "brep"],
    ["a.stp", "brep"],
    ["a.igs", "brep"],
    ["a.iges", "brep"],
    ["a.brep", "brep"],
    ["a.STL", "mesh"],
    ["a.glb", "mesh"],
    ["a.step.pdf", "unknown"],
    ["a.sldprt", "unknown"],
    ["", "unknown"],
  ])("treats %j as %s", (name, format) => {
    expect(service.detectFileFormat(name)).toBe(format);
  });

  it("accepts files up to and including 100 MB", () => {
    const limit = 104_857_600;
    expect(service.validateFileSize(limit)).toEqual({ valid: true });
    expect(service.validateFileSize(limit + 1)).toEqual({
      valid: false,
      message: "File size exceeds maximum of 100MB",
    });
  });
});
