// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deferred } from "~/test/components-harness";
import { useDownload } from "./useDownload";

const file = (disposition?: string) =>
  new Response("data", { headers: disposition ? { "Content-Disposition": disposition } : {} });

let saved: string[];
beforeEach(() => {
  saved = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push(this.download);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  const options = { onStart: vi.fn(), onComplete: vi.fn(), onError: vi.fn() };
  return { ...options, hook: renderHook(() => useDownload(options)).result };
}

describe("useDownload", () => {
  it.each([
    ["quoted", 'attachment; filename="Quote 12; rev B.pdf"', "Quote 12; rev B.pdf"],
    ["unquoted", "attachment; filename=part.step", "part.step"],
    ["missing", undefined, "fallback.bin"],
  ])("saves under the server's file name (%s)", async (_case, disposition, name) => {
    const { hook, onComplete } = setup(() => file(disposition));
    await act(() => hook.current.download("/f", "fallback.bin"));
    expect(saved).toEqual([name]);
    expect(onComplete).toHaveBeenCalledWith(name);
    expect(hook.current).toMatchObject({ isDownloading: false, error: null });
    expect(document.querySelector("a")).toBeNull();
  });

  // The download route sends names as `filename="..."` with `"` escaped as `\"`.
  it.each([
    ["an inch mark", String.raw`attachment; filename="Plate 2\" thick.step"`, 'Plate 2" thick.step'],
    ["a name outside ASCII", `attachment; filename="__.pdf"; filename*=UTF-8''%E5%9B%B3%E9%9D%A2.pdf`, "図面.pdf"],
    ["an apostrophe", `attachment; filename="Bob's part.step"`, "Bob's part.step"],
  ])("keeps %s in the name", async (_case, disposition, name) => {
    const { hook } = setup(() => file(disposition));
    await act(() => hook.current.download("/f"));
    expect(saved).toEqual([name]);
  });

  it("is busy until the file has arrived", async () => {
    const answer = deferred<Response>();
    const { hook, onStart } = setup(() => answer.promise);
    act(() => void hook.current.download("/f"));
    expect(hook.current.isDownloading).toBe(true);
    expect(onStart).toHaveBeenCalledOnce();
    await act(async () => answer.resolve(file()));
    await waitFor(() => expect(hook.current.isDownloading).toBe(false));
    expect(saved).toEqual(["download"]);
  });

  it.each([
    ["the server's text", () => new Response("Not allowed", { status: 403 }), "Not allowed"],
    ["the status", () => new Response("", { status: 404, statusText: "Not Found" }), "Download failed: Not Found"],
    ["the network error", () => Promise.reject(new Error("offline")), "offline"],
    ["a general message", () => Promise.reject("?"), "Download failed"],
  ])("saves nothing and reports %s", async (_case, answer, message) => {
    const { hook, onError, onComplete } = setup(answer);
    await act(() => hook.current.download("/f"));
    expect(saved).toEqual([]);
    expect(hook.current.error?.message).toBe(message);
    expect(onError).toHaveBeenCalledWith(new Error(message));
    expect(onComplete).not.toHaveBeenCalled();
    expect(hook.current.isDownloading).toBe(false);
  });

  it("clears the last error when trying again", async () => {
    const answers = [new Response("Busy", { status: 503 }), file()];
    const { hook } = setup(() => answers.shift()!);
    await act(() => hook.current.download("/f"));
    expect(hook.current.error?.message).toBe("Busy");
    await act(() => hook.current.download("/f"));
    expect(hook.current.error).toBeNull();
  });
});
