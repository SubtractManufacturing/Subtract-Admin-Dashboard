// @vitest-environment happy-dom
import { fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRowLink } from "./useRowLink";

const navigate = vi.fn();
vi.mock("@remix-run/react", () => ({
  useNavigate: () => navigate,
}));

function Row({ href }: { href: string }) {
  const rowLink = useRowLink();
  return (
    <div data-testid="row" {...rowLink(href)}>
      <button type="button" data-testid="inner" onClick={(e) => e.stopPropagation()}>
        inner
      </button>
    </div>
  );
}

describe("useRowLink", () => {
  let openSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    navigate.mockReset();
    openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  });
  afterEach(() => {
    openSpy.mockRestore();
  });

  it("navigates on a plain left click", () => {
    const { getByTestId } = render(<Row href="/orders/O-101" />);
    fireEvent.click(getByTestId("row"));
    expect(navigate).toHaveBeenCalledWith("/orders/O-101");
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("opens a new tab on ctrl/cmd + click instead of navigating", () => {
    const { getByTestId } = render(<Row href="/quotes/7" />);
    fireEvent.click(getByTestId("row"), { ctrlKey: true });
    fireEvent.click(getByTestId("row"), { metaKey: true });
    expect(navigate).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(openSpy).toHaveBeenCalledWith("/quotes/7", "_blank", "noopener,noreferrer");
  });

  it("opens a new tab on middle click", () => {
    const { getByTestId } = render(<Row href="/quotes/7" />);
    fireEvent(
      getByTestId("row"),
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    );
    expect(openSpy).toHaveBeenCalledWith("/quotes/7", "_blank", "noopener,noreferrer");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("does not navigate when the click ends a text selection, but ctrl/cmd still opens a tab", () => {
    const selSpy = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "O-101" } as Selection);
    try {
      const { getByTestId } = render(<Row href="/orders/O-101" />);
      fireEvent.click(getByTestId("row"));
      expect(navigate).not.toHaveBeenCalled();

      fireEvent.click(getByTestId("row"), { ctrlKey: true });
      expect(openSpy).toHaveBeenCalledWith("/orders/O-101", "_blank", "noopener,noreferrer");
    } finally {
      selSpy.mockRestore();
    }
  });

  it("ignores clicks that an inner control stopped", () => {
    const { getByTestId } = render(<Row href="/orders/O-101" />);
    fireEvent.click(getByTestId("inner"));
    expect(navigate).not.toHaveBeenCalled();
  });
});
