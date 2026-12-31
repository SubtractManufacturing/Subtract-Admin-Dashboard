// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, redirect, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import SetupPassword from "~/routes/setup-password";

vi.mock("~/lib/auth.server", () => ({}));
vi.mock("~/lib/supabase.server", () => ({}));
vi.mock("~/lib/staff-password.server", () => ({}));

type Step = { type: string; email: string; needsCode: boolean } | null;

function show(entry: string, step: Step, afterRedeem: Step = null) {
  const posts: Record<string, string>[] = [];
  let current = step;
  const router = createMemoryRouter(
    [
      {
        id: "setup",
        path: "/setup-password",
        Component: SetupPassword,
        loader: () => ({ done: false, step: current }),
        async action({ request }) {
          // Tokens must reach the server in the body only.
          expect(request.url).not.toContain("token");
          posts.push(Object.fromEntries(await request.formData()) as Record<string, string>);
          current = afterRedeem;
          return afterRedeem ? redirect("/setup-password") : { error: "Already used." };
        },
      },
    ],
    {
      initialEntries: [entry],
      hydrationData: { loaderData: { setup: { done: false, step } } },
    },
  );
  render(<RouterProvider router={router} />);
  return posts;
}

const other = { type: "recovery", email: "old@subtract.test", needsCode: false };

it("waits for a click, then posts the token and asks for a code", async () => {
  const ada = { type: "recovery", email: "ada@subtract.test", needsCode: true };
  const posts = show("/setup-password#type=recovery&token=abc", other, ada);
  // The new link wins over a step this browser left unfinished.
  expect(screen.queryByText(/old@subtract.test/)).not.toBeInTheDocument();
  expect(posts).toEqual([]);

  await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
  expect(posts).toEqual([{ intent: "redeem", type: "recovery", token: "abc" }]);
  expect(await screen.findByText(/ada@subtract.test/)).toBeVisible();
  expect(screen.getByLabelText("Authenticator code")).toBeRequired();
  expect(screen.queryByLabelText("Full Name")).not.toBeInTheDocument();
});

it("explains a used link", async () => {
  show("/setup-password#type=invite&token=abc", null);
  await userEvent.click(await screen.findByRole("button", { name: "Accept invitation" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Already used.");
  expect(screen.getByRole("link", { name: "Request a reset link" })).toHaveAttribute(
    "href",
    "/forgot-password",
  );
});

it("offers nothing for a link that carries a browser session", async () => {
  const posts = show("/setup-password#access_token=a&refresh_token=b&type=invite", null);
  expect(await screen.findByText("This link cannot be used")).toBeVisible();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  expect(posts).toEqual([]);
});
