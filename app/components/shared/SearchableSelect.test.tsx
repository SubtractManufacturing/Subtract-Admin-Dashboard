// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import SearchableSelect from "./SearchableSelect";

const options = [
  { value: "1", label: "Acme", secondaryLabel: "ann@acme.test" },
  { value: "2", label: "Beta", secondaryLabel: "bob@beta.test" },
  { value: "3", label: "Betamax" },
];

function setup(initial = "") {
  const onChange = vi.fn();
  function Page() {
    const [value, setValue] = useState(initial);
    return (
      <>
        <SearchableSelect label="Customer" value={value} options={options} onChange={(v) => { onChange(v); setValue(v); }} />
        <p>Elsewhere</p>
      </>
    );
  }
  render(<Page />);
  return { onChange, user: userEvent.setup(), box: screen.getByRole<HTMLInputElement>("textbox") };
}
const shown = () => screen.queryAllByRole("button").filter((b) => b.textContent).map((b) => b.textContent);

describe("SearchableSelect", () => {
  it("finds options by name or second line, whatever the case", async () => {
    const { user, box } = setup();
    await user.type(box, "BET");
    expect(shown()).toEqual(["Betabob@beta.test", "Betamax"]);
    await user.clear(box);
    await user.type(box, "ann@");
    expect(shown()).toEqual(["Acmeann@acme.test"]);
    await user.clear(box);
    await user.type(box, "zzz");
    expect(screen.getByText("No options found")).toBeVisible();
  });

  it("chooses with the mouse and shows the choice", async () => {
    const { user, box, onChange } = setup();
    await user.click(box);
    await user.click(screen.getByRole("button", { name: /Beta bob/ }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("2");
    expect(box).toHaveValue("Beta - bob@beta.test");
    expect(shown()).toEqual([]);
  });

  it("chooses with the keyboard and stops at both ends of the list", async () => {
    const { user, box, onChange } = setup();
    await user.click(box);
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}{Enter}");
    expect(onChange).toHaveBeenLastCalledWith("3");
    await user.click(box);
    await user.keyboard("{ArrowDown}{ArrowUp}{ArrowUp}{Enter}");
    expect(onChange).toHaveBeenLastCalledWith("1");
  });

  it("starts at the first match again when the search changes", async () => {
    const { user, box, onChange } = setup();
    await user.click(box);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    await user.type(box, "beta{Enter}");
    expect(onChange).toHaveBeenLastCalledWith("2");
  });

  it("chooses nothing when nothing matches", async () => {
    const { user, box, onChange } = setup("1");
    await user.type(box, "zzz{Enter}");
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    ["Escape", (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Escape}")],
    ["a click elsewhere", (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByText("Elsewhere"))],
  ])("keeps the old choice on %s", async (_how, leave) => {
    const { user, box, onChange } = setup("1");
    await user.type(box, "bet");
    await leave(user);
    expect(shown()).toEqual([]);
    expect(box).toHaveValue("Acme - ann@acme.test");
    expect(onChange).not.toHaveBeenCalled();
  });

  it.fails("BUG: the field has no accessible name", () => {
    setup();
    expect(screen.getByRole("textbox")).toHaveAccessibleName("Customer");
  });
});
