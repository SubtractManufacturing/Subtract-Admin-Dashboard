import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { mockServices } from "~/test/mocks/server";

import { formatCurrency, formatDate, formatNumber, formatPercentage, imageUrlToBase64 } from "./pdf-utils";

const services = mockServices();

describe("amounts and dates on customer documents", () => {
  it.each([
    [1234.5, "$1,234.50"],
    ["1234567.891", "$1,234,567.89"],
    ["0", "$0.00"],
    [null, "$0.00"],
    [-25, "-$25.00"],
    ["0.005", "$0.01"],
  ])("prints %j as %s", (amount, text) => {
    expect(formatCurrency(amount)).toBe(text);
  });

  it("prints dates long, short, or as to be decided", () => {
    const date = new Date("2026-03-07T17:00:00Z");
    expect(formatDate(date)).toBe("March 7, 2026");
    expect(formatDate(date, "short")).toBe("03/07/2026");
    expect(formatDate(null)).toBe("TBD");
  });

  it("prints zero, not a blank, for missing numbers", () => {
    expect([formatNumber(null), formatNumber(0), formatNumber(2.346), formatNumber(3, 0)]).toEqual(["0", "0.00", "2.35", "3"]);
    expect([formatPercentage(null), formatPercentage(0), formatPercentage(12.34)]).toEqual(["0%", "0.0%", "12.3%"]);
  });
});

describe("imageUrlToBase64", () => {
  const LOGO = "https://cdn.example/logo";

  it("embeds the image with the type the server reports", async () => {
    services.use(http.get(LOGO, () => new HttpResponse("<svg/>", { headers: { "content-type": "image/svg+xml" } })));
    expect(await imageUrlToBase64(LOGO)).toBe("data:image/svg+xml;base64,PHN2Zy8+");
  });

  it.each([
    ["missing", () => new HttpResponse("nope", { status: 404 })],
    ["unreachable", () => HttpResponse.error()],
  ])("uses a blank pixel when the image is %s, so the document still prints", async (_name, answer) => {
    services.use(http.get(LOGO, answer));
    const image = await imageUrlToBase64(LOGO);
    const png = Buffer.from(image.replace("data:image/png;base64,", ""), "base64");
    expect(png.subarray(1, 4).toString()).toBe("PNG");
  });
});
