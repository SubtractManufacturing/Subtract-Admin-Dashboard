// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import AudioPlayer from "./AudioPlayer";
import ImageViewer from "./ImageViewer";
import TextViewer from "./TextViewer";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("TextViewer", () => {
  const files = (answers: Record<string, Response>) =>
    vi.stubGlobal("fetch", vi.fn(async (url: string) => answers[url]));

  it("shows markup in a file as text, with line numbers that can be hidden", async () => {
    files({ "/a.html": new Response("<b>one</b>\n\nthree") });
    const { container } = render(<TextViewer url="/a.html" fileName="a.html" />);
    expect(await screen.findByText("<b>one</b>")).toBeInTheDocument();
    expect(container.querySelector("b")).toBeNull();
    expect(screen.getByText("html")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("Toggle line numbers"));
    expect(screen.queryByText("3")).toBeNull();
    expect(screen.getByText("three")).toBeInTheDocument();
  });

  it("copies the whole file", async () => {
    files({ "/a.txt": new Response("one\ntwo") });
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    render(<TextViewer url="/a.txt" fileName="a.txt" />);
    fireEvent.click(await screen.findByTitle("Copy to clipboard"));
    expect(writeText).toHaveBeenCalledWith("one\ntwo");
  });

  it("says when a file cannot be loaded, and recovers on the next one", async () => {
    files({ "/gone.txt": new Response("secret stack trace", { status: 404 }), "/ok.txt": new Response("fine") });
    const { rerender } = render(<TextViewer url="/gone.txt" fileName="gone.txt" />);
    expect(await screen.findByText("Unable to load file")).toBeInTheDocument();
    expect(screen.queryByText("secret stack trace")).toBeNull();
    rerender(<TextViewer url="/ok.txt" fileName="ok.txt" />);
    expect(await screen.findByText("fine")).toBeInTheDocument();
    expect(screen.queryByText("Unable to load file")).toBeNull();
  });
});

describe("ImageViewer", () => {
  const press = (title: string, times = 1) => {
    for (let i = 0; i < times; i += 1) fireEvent.click(screen.getByTitle(title));
  };

  it("zooms between 50% and 500%, and resets for the next image", () => {
    const { rerender } = render(<ImageViewer url="/a.png" fileName="a.png" />);
    press("Zoom In");
    expect(screen.getByText("120%")).toBeInTheDocument();
    press("Zoom In", 20);
    expect(screen.getByText("500%")).toBeInTheDocument();
    press("Zoom Out", 30);
    expect(screen.getByText("50%")).toBeInTheDocument();
    rerender(<ImageViewer url="/b.png" fileName="b.png" />);
    expect(screen.getByText("100%")).toBeInTheDocument();
  });

  it("can be dragged only when zoomed in", () => {
    render(<ImageViewer url="/a.png" fileName="a.png" />);
    const image = screen.getByAltText("a.png");
    const drag = () => {
      fireEvent.mouseDown(image, { clientX: 10, clientY: 10 });
      fireEvent.mouseMove(image, { clientX: 40, clientY: 25 });
      fireEvent.mouseUp(image);
      fireEvent.mouseMove(image, { clientX: 400, clientY: 400 });
    };
    drag();
    expect(image.style.transform).toContain("translate(0px, 0px)");
    press("Zoom In");
    drag();
    expect(image.style.transform).toContain("translate(30px, 15px)");
  });

  it("names the image that cannot be shown", () => {
    render(<ImageViewer url="/a.png" fileName="a.png" />);
    fireEvent.error(screen.getByAltText("a.png"));
    expect(screen.getByText("Unable to load image")).toBeInTheDocument();
    expect(screen.queryByText("Loading image...")).toBeNull();
    expect(screen.queryByAltText("a.png")).toBeNull();
  });
});

describe("AudioPlayer", () => {
  it("shows the position and length once loaded", () => {
    const { container } = render(<AudioPlayer url="/a.mp3" fileName="a.mp3" contentType="audio/mpeg" />);
    const audio = container.querySelector("audio")!;
    expect(screen.getByText("Loading audio...")).toBeInTheDocument();
    Object.defineProperty(audio, "duration", { value: 125 });
    fireEvent(audio, new Event("loadedmetadata"));
    audio.currentTime = 65;
    fireEvent(audio, new Event("timeupdate"));
    expect(screen.getByText("1:05 / 2:05")).toBeInTheDocument();
    expect(screen.queryByText("Loading audio...")).toBeNull();
  });

  it("says when a file cannot be played", () => {
    const { container } = render(<AudioPlayer url="/a.mp3" fileName="a.mp3" contentType="audio/mpeg" />);
    fireEvent.error(container.querySelector("audio")!);
    expect(screen.getByText("Unable to play audio")).toBeInTheDocument();
  });
});
