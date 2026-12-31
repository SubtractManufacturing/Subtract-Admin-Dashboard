// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { createMemoryRouter, redirect, RouterProvider } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import PortalInvite from "~/routes/portal.invite";

vi.mock("~/lib/portal/auth.server", () => ({}));
vi.mock("~/lib/portal/credentials.server", () => ({}));
vi.mock("~/lib/portal/memberships.server", () => ({}));
vi.mock("~/lib/portal/readiness.server", () => ({}));
vi.mock("~/lib/portal/staff.server", () => ({}));
vi.mock("~/lib/portal/supabase.server", () => ({}));

const show = (name: string, email: string) => ({
  invite: { name, type: "vendor", email, fingerprint: "print-" + name },
  unusable: null,
  blocked: null as string | null,
  signedInAs: null as string | null,
  matches: false,
});
const invites: Record<string, ReturnType<typeof show>> = {
  a: show("North Mill", "sam@mill.test"),
  b: show("South Mill", "kim@south.test"),
};

/** The shared cookie and every form the server received. */
let cookie: string;
let posts: Record<string, string>[];
let release: () => void;

function page(entry: string) {
  return createMemoryRouter(
    [
      {
        id: "invite",
        path: "/portal/invite",
        Component: PortalInvite,
        loader: () => invites[cookie],
        async action({ request }) {
          // Tokens must reach the server in the body only.
          expect(request.url).not.toContain("token");
          const form = Object.fromEntries(await request.formData()) as Record<string, string>;
          posts.push(form);
          if (form.intent !== "open") return { error: "Out of date", existing: false };
          await new Promise<void>((resolve) => (release = resolve));
          cookie = form.token;
          return redirect("/portal/invite");
        },
      },
    ],
    {
      initialEntries: [entry],
      // The server rendered with whatever invitation the cookie held.
      hydrationData: { loaderData: { invite: invites[cookie] } },
    },
  );
}

beforeEach(() => {
  cookie = "a";
  posts = [];
  release = () => {};
});

it("renders no invitation on the server, which cannot see a new link", () => {
  const html = renderToString(<RouterProvider router={page("/portal/invite")} />);
  expect(html).toContain("Opening your link");
  expect(html).not.toMatch(/North Mill|sam@mill/);
});

it("never shows the older invitation while a new link is processed", async () => {
  const router = page("/portal/invite#token=b");
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(posts).toEqual([{ intent: "open", token: "b" }]));
  expect(screen.getByText("Opening your link…")).toBeVisible();
  expect(screen.queryByText(/North Mill/)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();

  release();
  expect(await screen.findByRole("heading", { name: "Join South Mill" })).toBeVisible();
  expect(router.state.location.hash).toBe("");
  expect(router.state.historyAction).toBe("REPLACE");
});

it("hides the current invitation when another link is opened in the same tab", async () => {
  const router = page("/portal/invite");
  render(<RouterProvider router={router} />);
  expect(await screen.findByRole("heading", { name: "Join North Mill" })).toBeVisible();
  expect(posts).toEqual([]);
  for (const [token, name] of [["b", "South Mill"], ["a", "North Mill"], ["a", "North Mill"]]) {
    posts.length = 0;
    await act(() => router.navigate("/portal/invite#token=" + token));
    await waitFor(() => expect(posts).toEqual([{ intent: "open", token }]));
    expect(screen.queryByRole("heading", { name: /Join/ })).toBeNull();
    release();
    expect(await screen.findByRole("heading", { name: "Join " + name })).toBeVisible();
  }
});

it("sends the displayed invitation and starts over when the cookie has changed", async () => {
  const user = userEvent.setup();
  render(<RouterProvider router={page("/portal/invite")} />);
  await user.type(await screen.findByLabelText("Your name"), "Sam");
  await user.type(screen.getByLabelText("Password"), "correct horse battery");
  await user.type(screen.getByLabelText("Confirm password"), "correct horse battery");
  cookie = "b"; // Another tab opened a different link.
  await user.click(screen.getByRole("button", { name: "Create sign-in and accept" }));

  expect(await screen.findByRole("heading", { name: "Join South Mill" })).toBeVisible();
  expect(posts[0]).toMatchObject({ intent: "create", invitation: "print-North Mill" });
  expect(screen.getByRole("alert")).toHaveTextContent("Out of date");
  // Nothing typed for the first person carries over to the second.
  expect(screen.getByLabelText("Your name")).toHaveValue("");
  expect(screen.getByLabelText("Password")).toHaveValue("");
});

it("offers no way to accept until a staff invitation is finished", async () => {
  invites.d = { ...show("West Mill", "pat@mill.test"), blocked: "Finish your staff invitation first." };
  cookie = "d";
  render(<RouterProvider router={page("/portal/invite")} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("staff invitation");
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByLabelText("Password")).toBeNull();
});

it("sends the displayed invitation when a signed-in person accepts", async () => {
  invites.c = { ...show("East Mill", "lee@mill.test"), signedInAs: "lee@mill.test", matches: true };
  cookie = "c";
  render(<RouterProvider router={page("/portal/invite")} />);
  await userEvent.click(await screen.findByRole("button", { name: "Accept invitation" }));
  await waitFor(() =>
    expect(posts).toEqual([{ intent: "accept", invitation: "print-East Mill" }]),
  );
});
