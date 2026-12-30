// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import AccessHistory, {
  loader,
} from "~/routes/_protected.admin.access-history";

const { query, requireStaff } = vi.hoisted(() => ({
  query: vi.fn(),
  requireStaff: vi.fn(),
}));

vi.mock("~/lib/auth.server", () => ({ requireStaff }));
// Exercise the real admin gate and Drizzle SQL without opening a connection.
vi.mock("~/lib/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return { db: drizzle(query) };
});

const timestamp = "2026-03-10 10:24:13.001";
const path = "/admin/access-history";
const fileId = "817f051e-756a-450d-93ba-e86396e96c71";
const flag = (enabled: boolean) => ({
  rows: [
    [
      1,
      "admin_console_access",
      "Admin",
      null,
      enabled,
      timestamp,
      timestamp,
      null,
    ],
  ],
});

function staff(role: string) {
  requireStaff.mockResolvedValue({
    actor: { kind: "staff", role },
    headers: new Headers({ "X-Test-Auth": "refreshed" }),
  });
}

function load(search = "") {
  const request = new Request("http://localhost" + path + search);
  return loader({ request, params: {}, context: {} });
}

function show(data: unknown) {
  const router = createMemoryRouter(
    [{ id: "history", path, Component: AccessHistory }],
    {
      initialEntries: [path],
      hydrationData: { loaderData: { history: data } },
    },
  );
  render(<RouterProvider router={router} />);
}

beforeEach(() => {
  query.mockReset();
  requireStaff.mockReset();
  staff("Admin");
});

it("stops at the staff gate when there is no staff session", async () => {
  const denied = new Response(null, { status: 302 });
  requireStaff.mockRejectedValueOnce(denied);
  await expect(load()).rejects.toBe(denied);
  expect(query).not.toHaveBeenCalled();
});

it.each(["", "?view=sign-ins"])(
  "denies ordinary staff before reading history %s",
  async (search) => {
    staff("User");
    await expect(load(search)).rejects.toMatchObject({ status: 302 });
    expect(query).not.toHaveBeenCalled();
  },
);

it("denies elevated staff when the Admin Console flag is off", async () => {
  query.mockResolvedValueOnce(flag(false));
  await expect(load()).rejects.toMatchObject({ status: 302 });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][1]).toContain("admin_console_access");
});

it("shows where each sign-in attempt originated with bounded, filtered pagination", async () => {
  staff("Dev");
  query.mockResolvedValueOnce(flag(true)).mockResolvedValueOnce({
    rows: Array.from({ length: 26 }, (_, i) => [
      40 - i,
      timestamp,
      "lee@example.org",
      i === 0,
      i === 0 ? "portal" : "staff",
    ]),
  });
  const response = await load(
    "?view=sign-ins&email=lee%40example.org&older=41",
  );
  const [sql, params] = query.mock.calls[1];
  expect(sql).toContain('from "login_audit_logs"');
  expect(sql).not.toMatch(
    /ip_address|user_agent|failure_reason|portal_access_logs|event_logs|offset/,
  );
  expect(sql).toMatch(
    /lower\("login_audit_logs"."email"\).*"id" < .*order by .*"id" desc limit/,
  );
  expect(params).toEqual(["lee@example.org", 41, 26]);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("X-Test-Auth")).toBe("refreshed");
  const data = await response.json();
  expect(data.rows).toHaveLength(25);
  expect(data).toMatchObject({ newer: 40, older: 16 });
  show(data);
  expect(screen.getByText("Succeeded")).toBeVisible();
  expect(screen.getAllByText("Failed")).toHaveLength(24);
  expect(screen.getByRole("cell", { name: "Portal" })).toBeVisible();
  expect(screen.getAllByRole("cell", { name: "Staff" })).toHaveLength(24);
  expect(screen.getByRole("link", { name: "Older" })).toHaveAttribute(
    "href",
    path + "?view=sign-ins&older=16&email=lee%40example.org",
  );
});

it("orders newer results newest first and omits invalid submitted identities", async () => {
  query.mockResolvedValueOnce(flag(true)).mockResolvedValueOnce({
    rows: [
      [2, timestamp, "private input", false, "staff"],
      [3, timestamp, "lee@example.org", true, "staff"],
    ],
  });
  const data = await (await load("?view=sign-ins&newer=1")).json();
  expect(query.mock.calls[1][0]).toMatch(/"id" > .*order by .*"id" asc limit/);
  expect(data).toMatchObject({
    rows: [{ id: 3 }, { id: 2, email: "Invalid email" }],
    older: 2,
  });
  expect(data.newer).toBeUndefined();
});

it("filters sign-ins by site and keeps the filter while paging", async () => {
  query.mockResolvedValueOnce(flag(true)).mockResolvedValueOnce({
    rows: Array.from({ length: 26 }, (_, i) => [
      40 - i,
      timestamp,
      "lee@example.org",
      true,
      "portal",
    ]),
  });
  const data = await (await load("?view=sign-ins&source=portal")).json();
  expect(query.mock.calls[1][0]).toMatch(/where "login_audit_logs"."source" = /);
  expect(query.mock.calls[1][1]).toEqual(["portal", 26]);
  show(data);
  expect(screen.getByLabelText("Site")).toHaveValue("portal");
  expect(screen.getByRole("link", { name: "Older" })).toHaveAttribute(
    "href",
    path + "?view=sign-ins&older=16&source=portal",
  );
});

it("ignores an unknown sign-in site", async () => {
  query.mockResolvedValueOnce(flag(true)).mockResolvedValueOnce({ rows: [] });
  const data = await (await load("?view=sign-ins&source=other")).json();
  expect(query.mock.calls[1][1]).toEqual([26]);
  expect(data.source).toBeNull();
});

it("filters by job and shows a safe staff preview packet without claiming receipt", async () => {
  query.mockResolvedValueOnce(flag(true)).mockResolvedValueOnce({
    rows: [
      [
        fileId,
        timestamp,
        "staff",
        "staff-1",
        "lee@example.org",
        "account-1",
        "North Mill",
        "vendor",
        "SO-12",
        "packet",
        "SO-12.zip",
        [
          {
            id: "cad-1",
            name: "bracket.step",
            version: 3,
            storageKey: "private/bucket",
          },
          {
            id: "drawing-1",
            name: "https://private/?token=secret",
            revision: "B",
          },
          { name: "private%2fdoc", token: "secret" },
          null,
        ],
      ],
    ],
  });
  const data = await (await load("?job=SO-12&older=" + fileId)).json();
  const [sql, params] = query.mock.calls[1];
  expect(sql).toContain('from "portal_access_logs"');
  expect(sql).not.toMatch(/login_audit_logs|event_logs|offset/);
  expect(sql).toMatch(/"order_number" = .*"created_at", .*"id"\) </);
  expect(sql).toMatch(/order by .*"created_at" desc, .*"id" desc limit/);
  expect(params).toEqual(["staff", "SO-12", fileId, 26]);
  expect(JSON.stringify(data)).not.toMatch(/storageKey|private|token|secret/);
  show(data);
  for (const text of [
    "North Mill",
    "SO-12",
    "Staff preview",
    "Packet request",
    "SO-12.zip",
    "2 files",
  ]) {
    expect(screen.getByText(text)).toBeVisible();
  }
  expect(screen.getByText("bracket.step")).toHaveTextContent("Version 3");
  expect(screen.getByText("drawing-1")).toHaveTextContent("Rev B");
  expect(screen.queryByText(/downloaded|delivered/i)).toBeNull();
});

it("ignores malformed cursors and never forwards storage paths as filenames", async () => {
  query.mockResolvedValueOnce(flag(true)).mockResolvedValueOnce({
    rows: [
      [
        fileId,
        timestamp,
        "portal",
        "portal-1",
        null,
        "account-1",
        null,
        null,
        "SO-12",
        "download",
        "private/bucket/key",
        [],
      ],
    ],
  });
  const data = await (await load("?newer=invalid&limit=9999")).json();
  expect(query.mock.calls[1][1]).toEqual(["staff", 26]);
  expect(query.mock.calls[1][0]).toMatch(/order by .*"created_at" desc/);
  expect(data).toMatchObject({ view: "files", rows: [{ fileName: null }] });
  show(data);
  expect(screen.getByText("Portal user")).toBeVisible();
  expect(screen.getByText("portal-1")).toBeVisible();
  expect(screen.getByText("Download request")).toBeVisible();
});
