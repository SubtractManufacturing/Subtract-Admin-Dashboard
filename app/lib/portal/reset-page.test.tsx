// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import PortalReset from "~/routes/portal.reset";

vi.mock("~/lib/portal/auth.server", () => ({}));
vi.mock("~/lib/portal/credentials.server", () => ({}));
vi.mock("~/lib/portal/readiness.server", () => ({}));
vi.mock("~/lib/portal/supabase.server", () => ({}));

it("asks for a code only when the server does, keeping the password typed", async () => {
  const user = userEvent.setup();
  const posts: Record<string, string>[] = [];
  const answers = [
    { step: "code", error: null },
    { step: "code", error: "That code is not right." },
    { step: "link", error: "Too many incorrect codes." },
  ];
  const router = createMemoryRouter(
    [
      {
        path: "/portal/reset",
        Component: PortalReset,
        async action({ request }) {
          posts.push(Object.fromEntries(await request.formData()) as Record<string, string>);
          return answers[posts.length - 1];
        },
      },
    ],
    { initialEntries: ["/portal/reset#token=abc"] },
  );
  render(<RouterProvider router={router} />);
  const save = () => user.click(screen.getByRole("button", { name: "Change password" }));

  await user.type(await screen.findByLabelText("New password"), "a whole new secret");
  await user.type(screen.getByLabelText("Confirm new password"), "a whole new secret");
  expect(screen.queryByLabelText("Authenticator code")).toBeNull();
  await save();
  const code = await screen.findByLabelText("Authenticator code");
  expect(screen.queryByRole("alert")).toBeNull();
  // Without a code the server would try the used link again.
  expect(posts[0]).not.toHaveProperty("code");

  await user.type(code, "000000");
  await save();
  expect(await screen.findByRole("alert")).toHaveTextContent("not right");
  expect(posts[1]).toMatchObject({ password: "a whole new secret", code: "000000" });
  await save();
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Too many"));
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("link", { name: "Request a new link" })).toBeVisible();
});
