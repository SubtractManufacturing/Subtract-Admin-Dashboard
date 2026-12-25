// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { fireEvent, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderInApp } from "~/test/components-harness";
import { DataTable } from "./DataTable";

type Row = { id: number; name: string };
type Props = ComponentProps<typeof DataTable<Row>>;

function setup(props: Partial<Props> = {}) {
  const onDelete = vi.fn();
  const open = vi.fn();
  vi.stubGlobal("open", open);
  const app = renderInApp(
    <DataTable<Row>
      data={[{ id: 1, name: "First" }, { id: 2, name: "Second" }]}
      columns={[{ key: "name", header: "Name", render: (row) => row.name }]}
      rowActions={[{ label: "Delete", icon: "x", variant: "danger", onClick: onDelete }]}
      rowLinkHref={(row) => `/things/${row.id}`}
      viewMode="list"
      cardRender={(row) => <p>{row.name}</p>}
      getRowKey={(row) => row.id}
      {...props}
    />,
  );
  return { ...app, onDelete, open };
}

afterEach(() => vi.unstubAllGlobals());

describe.each(["list", "card"] as const)("DataTable as %s", (viewMode) => {
  it("opens the clicked row", async () => {
    const page = setup({ viewMode });
    await page.user.click(screen.getByText("Second"));
    expect(await screen.findByText("Navigated to /things/2")).toBeVisible();
  });

  it("opens a new tab with the middle button, Ctrl or Cmd", () => {
    const page = setup({ viewMode });
    fireEvent.click(screen.getByText("First"), { ctrlKey: true });
    fireEvent.click(screen.getByText("First"), { metaKey: true });
    fireEvent(screen.getByText("Second"), new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    fireEvent(screen.getByText("Second"), new MouseEvent("auxclick", { button: 2, bubbles: true, cancelable: true }));
    expect(page.open.mock.calls.map(([url]) => url)).toEqual(["/things/1", "/things/1", "/things/2"]);
    expect(screen.getByText("First")).toBeInTheDocument();
  });

  it("runs a row's action for that row without opening it", async () => {
    const page = setup({ viewMode });
    await page.user.click(screen.getAllByRole("button", { name: "Delete" })[1]);
    expect(page.onDelete).toHaveBeenCalledExactlyOnceWith({ id: 2, name: "Second" }, expect.anything());
    expect(screen.queryByText(/Navigated/)).not.toBeInTheDocument();
  });

  it("says when there is nothing", () => {
    setup({ viewMode, data: [], emptyMessage: "No quotes yet." });
    expect(screen.getByText("No quotes yet.")).toBeVisible();
  });
});

describe("DataTable by keyboard", () => {
  it.each(["{Enter}", " "])("opens a focused card with %j", async (key) => {
    const onRowClick = vi.fn();
    const page = setup({ viewMode: "card", rowLinkHref: undefined, onRowClick });
    screen.getByText("First").closest<HTMLElement>('[role="button"]')!.focus();
    await page.user.keyboard(key);
    expect(onRowClick).toHaveBeenCalledExactlyOnceWith({ id: 1, name: "First" });
  });

  it.fails("BUG: Enter on a card's Delete button opens the card instead", async () => {
    const page = setup({ viewMode: "card" });
    screen.getAllByRole("button", { name: "Delete" })[0].focus();
    await page.user.keyboard("{Enter}");
    expect(screen.queryByText(/Navigated/)).not.toBeInTheDocument();
    expect(page.onDelete).toHaveBeenCalledOnce();
  });

  it.fails("BUG: rows of the list cannot be reached with the keyboard", async () => {
    const page = setup({ rowActions: [] });
    await page.user.tab();
    await page.user.keyboard("{Enter}");
    expect(await screen.findByText("Navigated to /things/1")).toBeVisible();
  });
});
