// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import StaffMfa from "~/routes/mfa";

vi.mock("~/lib/audit-log", () => ({}));
vi.mock("~/lib/auth.server", () => ({}));

function show(enrolled: boolean) {
  const posts: Record<string, string>[] = [];
  let setups = 0;
  const data = { email: "ada@subtract.test", enrolled, next: "/quotes" };
  const router = createMemoryRouter(
    [
      {
        id: "mfa",
        path: "/mfa",
        Component: StaffMfa,
        loader: () => data,
        async action({ request }) {
          const form = Object.fromEntries(await request.formData()) as Record<string, string>;
          posts.push(form);
          if (form.intent === "verify")
            return { error: "That code is not right.", factorId: form.factorId };
          const factorId = "f" + ++setups;
          return { enrollment: { factorId, qrCode: "data:,", secret: "KEY" + setups } };
        },
      },
    ],
    { initialEntries: ["/mfa"], hydrationData: { loaderData: { mfa: data } } },
  );
  render(<RouterProvider router={router} />);
  return posts;
}

it("keeps the QR code after a wrong code and clears the error on restart", async () => {
  const posts = show(false);
  expect(screen.getByText("Account: ada@subtract.test")).toBeVisible();
  expect(screen.queryByLabelText("6-digit code")).not.toBeInTheDocument();
  expect(screen.queryByText(/Lost your device|lose this device/i)).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Show QR code" }));
  expect(await screen.findByText("KEY1")).toBeVisible();
  expect(screen.getByText("Connect your authenticator app to finish signing in.")).toBeVisible();

  await userEvent.type(screen.getByLabelText("6-digit code"), "000000");
  await userEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("That code is not right.");
  expect(posts.at(-1)).toEqual({ intent: "verify", next: "/quotes", factorId: "f1", code: "000000" });
  expect(screen.getByText("KEY1")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Start again with a new key" }));
  expect(await screen.findByText("KEY2")).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("asks enrolled staff for a code and explains a lost device", async () => {
  show(true);
  expect(screen.getByText("Account: ada@subtract.test")).toBeVisible();
  expect(screen.getByLabelText("6-digit code")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Show QR code" })).not.toBeInTheDocument();
  expect(screen.getByText(/Lost your device\?/)).toBeVisible();
});
