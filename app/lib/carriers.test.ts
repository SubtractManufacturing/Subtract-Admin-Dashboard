import { describe, expect, it } from "vitest";

import { CARRIERS, detectCarrier, getCarrier, getCarrierLabel, getTrackingUrl } from "./carriers";

describe("tracking links sent to customers", () => {
  it.each([
    ["USPS", "9400111899223397670009", "https://tools.usps.com/go/TrackConfirmAction?tLabels=9400111899223397670009"],
    ["UPS", " 1Z999AA10123456784 ", "https://www.ups.com/track?tracknum=1Z999AA10123456784"],
    ["FEDEX", "123456789012", "https://www.fedex.com/fedextrack/?trknbr=123456789012"],
    ["DHL", "1234567890", "https://www.dhl.com/us-en/home/tracking.html?tracking-id=1234567890"],
    ["ONTRAC", "C12345678901234", "https://www.ontrac.com/tracking/?number=C12345678901234"],
  ])("%s", (code, number, url) => {
    expect(getTrackingUrl(code, number)).toBe(url);
  });

  it("cannot be broken by what staff type as a number", () => {
    expect(getTrackingUrl("UPS", "1Z&x=1#y")).toBe("https://www.ups.com/track?tracknum=1Z%26x%3D1%23y");
  });

  it.each(["OTHER", "ups", "", null, undefined])("has no link for %j", (code) => {
    expect(getTrackingUrl(code, "1")).toBeNull();
  });
});

describe("carrier lookup", () => {
  it("labels known codes only", () => {
    expect(getCarrierLabel("FEDEX")).toBe("FedEx");
    expect(getCarrier("DHL")?.abbr).toBe("DHL");
    for (const code of ["nope", "", null, undefined]) {
      expect([getCarrierLabel(code), getCarrier(code)]).toEqual([null, null]);
    }
  });

  it.each([
    ["1Z999AA1012345678", null],
    ["1Z999AA101234567845", null],
    ["94001118992233976700", "USPS"],
    ["940011189922339767", null],
    ["9612019012345678901234", "FEDEX"],
    ["12345678901", null],
    ["12345678901234", null],
    ["JD01460000616159096", null],
    ["ea123456789us", "USPS"],
  ])("reads %s as %s", (number, code) => {
    expect(detectCarrier(number)).toBe(code);
  });

  it("only detects carriers the app can link to", () => {
    const linkable = CARRIERS.map((c) => c.code).filter((code) => getTrackingUrl(code, "1"));
    expect(linkable).toEqual(["USPS", "UPS", "FEDEX", "DHL", "ONTRAC"]);
  });
});
