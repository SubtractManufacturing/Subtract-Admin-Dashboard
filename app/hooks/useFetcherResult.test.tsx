// @vitest-environment happy-dom
import { useFetcher, useRevalidator } from "@remix-run/react";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { renderInApp } from "~/test/components-harness";
import { useFetcherResult } from "./useFetcherResult";

type Props = { state: "idle" | "loading" | "submitting"; data?: { n: number } };

function setup(initialProps: Props) {
  const seen: unknown[] = [];
  // A new callback on every render, as components pass.
  const hook = renderHook((props: Props) => useFetcherResult({ data: undefined, ...props }, (data) => seen.push(data)), {
    initialProps,
  });
  return { seen, change: (props: Props) => act(() => hook.rerender(props)) };
}

describe("useFetcherResult", () => {
  it("reports each answer once, even the same one twice", () => {
    const answer = { n: 1 };
    const { seen, change } = setup({ state: "idle" });
    change({ state: "submitting" });
    change({ state: "loading", data: answer });
    expect(seen).toEqual([]);
    change({ state: "idle", data: answer });
    change({ state: "idle", data: answer });
    expect(seen).toEqual([answer]);
    change({ state: "submitting", data: answer });
    change({ state: "idle", data: answer });
    expect(seen).toEqual([answer, answer]);
  });

  it("ignores an answer from before the component appeared", () => {
    expect(setup({ state: "idle", data: { n: 1 } }).seen).toEqual([]);
  });

  it("reloads the page once when the result asks for it", async () => {
    const onResult = vi.fn();
    function Page() {
      const fetcher = useFetcher();
      const revalidator = useRevalidator();
      const [, render] = useState(0);
      useFetcherResult(fetcher, (data) => {
        onResult(data);
        render((n) => n + 1);
        revalidator.revalidate();
      });
      return <button onClick={() => fetcher.submit({}, { method: "post" })}>Save</button>;
    }
    const app = renderInApp(<Page />);
    await app.user.click(screen.getByRole("button"));
    await waitFor(() => expect(onResult).toHaveBeenCalledOnce());
    expect(await app.keepsReloading()).toBe(false);
    expect(onResult).toHaveBeenCalledOnce();
  });
});
