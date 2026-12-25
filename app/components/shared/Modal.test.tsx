// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import Modal from "./Modal";

function setup() {
  function Page() {
    const [outer, setOuter] = useState(true);
    const [inner, setInner] = useState(false);
    return (
      <>
        <Modal isOpen={outer} onClose={() => setOuter(false)} title="Edit order">
          <button onClick={() => setInner(true)}>More</button>
        </Modal>
        <Modal isOpen={inner} onClose={() => setInner(false)} title="Really ship?" zIndex={60}>
          <p>Question</p>
        </Modal>
      </>
    );
  }
  render(<Page />);
  return userEvent.setup();
}
const titles = () => screen.queryAllByRole("dialog").map((d) => d.querySelector("h2")!.textContent);

describe("Modal", () => {
  it("is announced by its title and takes the focus", () => {
    setup();
    expect(screen.getByRole("dialog", { name: "Edit order" })).toHaveFocus();
    expect(document.body.style.overflow).toBe("hidden");
  });

  it("closes on Escape, on its button and on a click beside it, not inside it", async () => {
    const close = [
      (user: ReturnType<typeof setup>) => user.keyboard("{Escape}"),
      (user: ReturnType<typeof setup>) => user.click(screen.getByRole("button", { name: "Close modal" })),
      (user: ReturnType<typeof setup>) => user.click(screen.getByRole("dialog").parentElement!),
    ];
    for (const how of close) {
      const user = setup();
      await user.click(screen.getByRole("heading"));
      expect(titles()).toEqual(["Edit order"]);
      await how(user);
      expect(titles()).toEqual([]);
      expect(document.body.style.overflow).toBe("");
    }
  });

  it("closes only the top one of two", async () => {
    const user = setup();
    await user.click(screen.getByRole("button", { name: "More" }));
    expect(titles()).toEqual(["Edit order", "Really ship?"]);
    await user.keyboard("{Escape}");
    expect(titles()).toEqual(["Edit order"]);
  });

  it.fails("BUG: a dialog on top of another is announced with the lower one's title", async () => {
    const user = setup();
    await user.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("dialog", { name: "Really ship?" })).toBeInTheDocument();
  });

  it.fails("BUG: the page behind can be scrolled again once the upper of two dialogs closes", async () => {
    const user = setup();
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.keyboard("{Escape}");
    expect(document.body.style.overflow).toBe("hidden");
  });
});
