// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useDownload } from "./useDownload";

const save = vi.fn();

beforeEach(() => {
  save.mockReset();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    save(this.download);
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:file");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function download(finalUrl: string, redirected: boolean) {
  const response = new Response("content", {
    headers: { "Content-Disposition": 'attachment; filename="part.step"' },
  });
  Object.defineProperties(response, { url: { value: finalUrl }, redirected: { value: redirected } });
  vi.stubGlobal("fetch", vi.fn(async () => response));
  const onError = vi.fn();
  const { result } = renderHook(() => useDownload({ onError }));
  await act(() => result.current.download("/download/part/1"));
  return { error: result.current.error, onError };
}

it.each(["/login?next=%2Fdownload%2Fpart%2F1", "/mfa?next=%2Fdownload%2Fpart%2F1"])(
  "asks for a new sign-in instead of saving %s",
  async (path) => {
    const { error, onError } = await download(window.location.origin + path, true);
    expect(error?.message).toMatch(/sign in again/);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(save).not.toHaveBeenCalled();
  },
);

it.each([
  ["a direct file", () => `${window.location.origin}/download/part/1`, false],
  ["a redirect to storage", () => "https://storage.example.org/login", true],
  ["a redirect to another file route", () => `${window.location.origin}/download/s3/login`, true],
])("saves %s", async (_name, url, redirected) => {
  expect((await download(url(), redirected)).error).toBeNull();
  expect(save).toHaveBeenCalledExactlyOnceWith("part.step");
});
