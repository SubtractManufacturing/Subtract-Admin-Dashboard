import { TEST_USERS } from "../../app/test/mocks/users";
import { expect, open, test } from "../support/fixtures";

test.use({ role: null });

test("staff sign in and land on the page they asked for @mobile", async ({ page }) => {
  await open(page, "/quotes");
  await expect(page).toHaveURL(/\/login\?next=%2Fquotes/);

  await page.getByLabel("Email").fill(TEST_USERS.user.email);
  await page.getByLabel("Password").fill(TEST_USERS.user.password);
  await page.getByRole("button", { name: "Sign In" }).click();

  await expect(page).toHaveURL(/\/quotes$/);
});

test.describe("refused logins", () => {
  // The browser logs the 400 that carries the form error.
  test.use({ allowedErrors: [/status of 400/] });

  test("a wrong password shows the reason and stays on login", async ({ page, unique }) => {
    await open(page, "/login");
    await page.getByLabel("Email").fill(`${unique("nobody").replace(" ", "-")}@staff.example`);
    await page.getByLabel("Password").fill("wrong");
    await page.getByRole("button", { name: "Sign In" }).click();

    await expect(page.getByText(/Invalid login credentials/)).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
  });
});

test("a Supabase login without a staff record is turned away", async ({ page }) => {
  await open(page, "/login");
  await page.getByLabel("Email").fill(TEST_USERS.outsider.email);
  await page.getByLabel("Password").fill(TEST_USERS.outsider.password);
  await page.getByRole("button", { name: "Sign In" }).click();

  await expect(page.getByText(/does not have access/)).toBeVisible();
});
