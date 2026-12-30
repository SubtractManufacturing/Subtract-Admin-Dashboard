/**
 * Renders a component inside a real Remix data router, so `useFetcher`,
 * `useRevalidator` and `useNavigate` behave as in the app. Every form the
 * component posts is recorded in `submissions`; `respond` decides the answer.
 */
import { createRemixStub } from "@remix-run/testing";
import { useLocation } from "@remix-run/react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

export type Submission = {
  /** Path it was posted to; "/" is the page the component is on. */
  path: string;
  /** Text fields. Files are shown by name. */
  fields: Record<string, string>;
  form: FormData;
};

type Options = {
  respond?: (submission: Submission) => unknown;
  /** Answer for `fetcher.load` of any other page. */
  load?: (url: URL) => unknown;
  /** Awaited by the page's own loader, i.e. on first render and every revalidation. */
  revalidate?: () => unknown;
  /** Data of the page's own loader. */
  pageData?: Record<string, unknown>;
  initialEntry?: string;
};

function Elsewhere() {
  const { pathname, search } = useLocation();
  return <p>Navigated to {pathname + search}</p>;
}

export function renderInApp(ui: ReactNode, options: Options = {}) {
  const submissions: Submission[] = [];
  let pageLoads = 0;

  const action = async ({ request }: { request: Request }) => {
    const form = await request.formData();
    const fields: Record<string, string> = {};
    form.forEach((value, key) => {
      fields[key] = typeof value === "string" ? value : value.name;
    });
    const submission = { path: new URL(request.url).pathname, fields, form };
    submissions.push(submission);
    return (await options.respond?.(submission)) ?? { success: true };
  };

  const Stub = createRemixStub([
    {
      id: "page",
      path: "/",
      Component: () => <>{ui}</>,
      action,
      loader: async () => {
        pageLoads += 1;
        // Like a real server, answer after React has shown the loading state.
        await new Promise((resolve) => setTimeout(resolve, 30));
        await options.revalidate?.();
        return options.pageData ?? {};
      },
      HydrateFallback: () => null,
    },
    {
      id: "elsewhere",
      path: "*",
      Component: Elsewhere,
      action,
      loader: async ({ request }: { request: Request }) =>
        (await options.load?.(new URL(request.url))) ?? {},
    },
  ]);

  const view = render(
    <Stub
      initialEntries={[options.initialEntry ?? "/"]}
      hydrationData={{ loaderData: { page: options.pageData ?? {} } }}
    />,
  );
  return {
    ...view,
    user: userEvent.setup(),
    submissions,
    /** How often the page's loader ran again after the first render. */
    revalidations: () => pageLoads,
    /** True when the page goes on reloading its data by itself. */
    keepsReloading: () => {
      const start = pageLoads;
      return waitFor(
        () => {
          if (pageLoads < start + 3) throw new Error("not reloading");
          return true;
        },
        { timeout: 2000 },
      ).catch(() => false);
    },
  };
}

/**
 * The control under a visible caption. Only for `FormField` inputs, whose
 * <label> is not tied to its control (see FormField.test.tsx).
 */
export function fieldUnder(
  caption: string | RegExp,
  container: HTMLElement = document.body,
): HTMLInputElement {
  const label = Array.from(container.querySelectorAll("label")).find((element) => {
    const text = (element.textContent ?? "").replace(/\s*\*$/, "").trim();
    return typeof caption === "string" ? text === caption : caption.test(text);
  });
  const control = label?.parentElement?.querySelector<HTMLInputElement>("input, textarea, select");
  if (!control) throw new Error(`No field captioned ${caption}\n${screen.queryByRole("dialog")?.textContent ?? ""}`);
  return control;
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
