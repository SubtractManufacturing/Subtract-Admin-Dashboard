// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Fragment, useCallback, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { hydrateRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";

import FileViewerModal from "./FileViewerModal";
import Modal from "./Modal";
import SearchableSelect from "./SearchableSelect";

// Remix hydrates `document`, so in production React listens on the same node as
// Modal: stopPropagation() in a component does not keep a key from the dialog.
// Not in Modal.test.tsx: React does not listen on `document` once a page of
// another root was rendered in it.
const html = (page?: ReactNode) => <html lang="en"><head /><body>{page}</body></html>;
document.documentElement.lang = "en";
const root = hydrateRoot(document, html());
let pages = 0;
function mount(page: ReactNode) {
  act(() => root.render(html(<Fragment key={++pages}>{page}</Fragment>)));
  return userEvent.setup();
}
const titles = () => screen.queryAllByRole("dialog").map((d) => d.querySelector("h2")?.textContent);

describe("Modal with React mounted on the document", () => {
  function Dialog({ title, children }: { title: string; children?: ReactNode }) {
    const [open, setOpen] = useState(true);
    // A real key press lets React render between two listeners; flushSync does so here.
    const close = useCallback(() => flushSync(() => setOpen(false)), []);
    return <Modal isOpen={open} onClose={close} title={title}>{children}</Modal>;
  }

  it("closes only the open list on the first Escape, and itself on the second", async () => {
    const user = mount(
      <Dialog title="New quote">
        <SearchableSelect label="Customer" value="" onChange={() => {}} options={[{ value: "1", label: "Acme" }]} />
      </Dialog>,
    );
    await user.click(screen.getByRole("textbox"));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("button", { name: "Acme" })).not.toBeInTheDocument();
    expect(titles()).toEqual(["New quote"]);
    await user.keyboard("{Escape}");
    expect(titles()).toEqual([]);
  });

  it("closes one dialog per Escape, also when the lower one listens last", async () => {
    function Page() {
      const [lower, showLower] = useState(false);
      return (
        <>
          <button onClick={() => showLower(true)}>Lower</button>
          {lower && <Dialog title="Lower" />}
          <Dialog title="Upper" />
        </>
      );
    }
    const user = mount(<Page />);
    await user.click(screen.getByRole("button", { name: "Lower" }));
    expect(titles()).toEqual(["Lower", "Upper"]);
    await user.keyboard("{Escape}");
    expect(titles()).toEqual(["Lower"]);
  });

  it("stays open when Escape closes a file shown on top of it", async () => {
    function Page() {
      const [file, showFile] = useState(true);
      return (
        <>
          <Dialog title="Send quote" />
          <FileViewerModal isOpen={file} onClose={() => flushSync(() => showFile(false))} fileUrl="/a.png" fileName="a.png" />
        </>
      );
    }
    const user = mount(<Page />);
    act(() => screen.getByRole("button", { name: "Close modal overlay" }).focus());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("button", { name: "Close modal overlay" })).not.toBeInTheDocument();
    expect(titles()).toEqual(["Send quote"]);
  });
});
