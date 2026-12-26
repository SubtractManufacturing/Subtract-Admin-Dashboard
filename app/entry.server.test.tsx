import type { EntryContext } from "@remix-run/node";
import { Suspense, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import handleRequest from "./entry.server";

const BOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const BROWSER = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";

function contextFor(Page: () => ReactNode): EntryContext {
  const match = { params: {}, pathname: "/", pathnameBase: "/", route: { id: "root", path: "" } };
  return {
    manifest: { version: "1", url: "/manifest.js", entry: { module: "/entry.js", imports: [] }, routes: { root: { id: "root", path: "", module: "/root.js" } } },
    routeModules: { root: { default: Page } },
    staticHandlerContext: { matches: [match], loaderData: {}, actionData: null, errors: null, location: { pathname: "/", search: "", hash: "", state: null, key: "default" }, basename: "", statusCode: 200, loaderHeaders: {}, actionHeaders: {}, activeDeferreds: null },
    future: {},
    isSpaMode: false,
  } as unknown as EntryContext;
}

const render = (userAgent: string, Page: () => ReactNode, status = 200) =>
  handleRequest(
    new Request("http://localhost/", { headers: { "user-agent": userAgent } }),
    status,
    new Headers({ "Set-Cookie": "session=renewed" }),
    contextFor(Page),
  ) as Promise<Response>;

/** Something that is not ready when the page starts, like deferred data. */
function slowContent() {
  let ready = false;
  let release = () => {};
  const loading = new Promise<void>((resolve) => {
    release = () => {
      ready = true;
      resolve();
    };
  });
  function Slow() {
    if (!ready) throw loading;
    return <p>slow content</p>;
  }
  const Page = () => (
    <main>
      <h1>Orders</h1>
      <Suspense fallback={<p>loading</p>}><Slow /></Suspense>
    </main>
  );
  return { Page, release: () => release() };
}

describe("the HTML response", () => {
  it.each([["a browser", BROWSER], ["a crawler", BOT]])("keeps the status and cookies the routes set, for %s", async (_who, agent) => {
    const response = await render(agent, () => <h1>Not here</h1>, 404);
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe("text/html");
    expect(response.headers.get("Set-Cookie")).toBe("session=renewed");
    expect(await response.text()).toContain("<h1>Not here</h1>");
  });

  it("starts at once for a browser and sends the rest when it is ready", async () => {
    const { Page, release } = slowContent();
    const response = await render(BROWSER, Page);
    release();
    const html = await response.text();
    expect(html.indexOf("loading")).toBeGreaterThan(-1);
    expect(html.indexOf("slow content")).toBeGreaterThan(html.indexOf("loading"));
  });

  it("waits for the whole page before answering a crawler", async () => {
    const { Page, release } = slowContent();
    const answered = vi.fn();
    const pending = render(BOT, Page).then((response) => {
      answered();
      return response;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).not.toHaveBeenCalled();
    release();
    const html = await (await pending).text();
    expect(html).toContain("slow content");
    expect(html).not.toContain("loading");
  });

  it.each([["a browser", BROWSER], ["a crawler", BOT]])("reports a page that cannot render instead of sending half of it to %s", async (_who, agent) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // A crash outside every error boundary.
    const context = contextFor(() => null);
    context.staticHandlerContext.matches = null as never;
    await expect(
      handleRequest(new Request("http://localhost/", { headers: { "user-agent": agent } }), 200, new Headers(), context),
    ).rejects.toThrow();
  });
});
