import { describe, expect, it } from "vitest";

import { sortQuotesForList } from "./quote-sort";

describe("sortQuotesForList", () => {
  it("puts RFQ and Draft quotes above every other status", () => {
    const quotes = [
      { id: 1, status: "Sent" },
      { id: 2, status: "Draft" },
      { id: 3, status: "Accepted" },
      { id: 4, status: "RFQ" },
      { id: 5, status: "Expired" },
    ];

    expect(sortQuotesForList(quotes).map((q) => q.id)).toEqual([2, 4, 1, 3, 5]);
  });

  it("keeps the incoming (newest-first) order within each group", () => {
    const quotes = [
      { id: 10, status: "Sent" },
      { id: 9, status: "RFQ" },
      { id: 8, status: "Rejected" },
      { id: 7, status: "Draft" },
      { id: 6, status: "RFQ" },
    ];

    expect(sortQuotesForList(quotes).map((q) => q.id)).toEqual([
      9, 7, 6, 10, 8,
    ]);
  });

  it("does not mutate the input array", () => {
    const quotes = [
      { id: 1, status: "Sent" },
      { id: 2, status: "RFQ" },
    ];
    sortQuotesForList(quotes);
    expect(quotes.map((q) => q.id)).toEqual([1, 2]);
  });
});
