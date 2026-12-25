import { randomUUID } from "node:crypto";

import { TEST_USERS } from "../../app/test/mocks/users";
import { withLock } from "../support/data";
import { HYDRATION_BUG, expect, open, test } from "../support/fixtures";
import { dialog, field, saved } from "../support/ui";

test.use({ allowedErrors: [HYDRATION_BUG] });

test.describe("as an admin", () => {
  test.use({ role: "admin" });

  test("a colleague is invited, and only a developer can promote them", async ({ page, outbox, unique }) => {
    const email = `${unique("newhire").replace(" ", "-")}@staff.example`;

    await open(page, "/admin/users");
    await page.getByRole("button", { name: "Invite User" }).click();
    await page.getByPlaceholder("name@company.com").fill(email);
    await page.getByRole("button", { name: "Continue" }).click();
    const confirm = dialog(page, "Confirm Your Identity");
    await field(confirm, "Confirm Your Password").fill(TEST_USERS.admin.password);
    await confirm.getByRole("button", { name: "Send Invite" }).click();
    await expect(page.getByRole("row", { name: email })).toContainText("pending");
    await outbox.waitFor("supabase", email);

    await page.getByRole("link", { name: email }).click();
    await expect(page.getByRole("heading", { name: "Access Management" })).toBeVisible();
    await expect(field(page, "Role").getByRole("option")).toHaveText(["User"]);
  });

  test.describe("with a wrong password", () => {
    test.use({ allowedErrors: [new RegExp(`${HYDRATION_BUG.source}|status of 40\\d`)] });

    test("the invite is not sent", async ({ page, outbox, unique }) => {
      const email = `${unique("intruder").replace(" ", "-")}@staff.example`;
      await open(page, "/admin/users");
      await page.getByRole("button", { name: "Invite User" }).click();
      await page.getByPlaceholder("name@company.com").fill(email);
      await page.getByRole("button", { name: "Continue" }).click();
      const confirm = dialog(page, "Confirm Your Identity");
      await field(confirm, "Confirm Your Password").fill("not-my-password");
      await confirm.getByRole("button", { name: "Send Invite" }).click();
      await expect(confirm).toContainText(/password/i);
      await expect(confirm).toContainText(/incorrect|invalid|wrong/i);
      expect(outbox.all("supabase", "invite").filter((call) => JSON.stringify(call).includes(email))).toEqual([]);
    });
  });
});

test.describe("as a developer", () => {
  test.use({ role: "dev" });

  test("a colleague's role is changed after confirming the password", async ({ page, sql, unique }) => {
    const email = `${unique("promoted").replace(" ", "-")}@staff.example`;
    const id = randomUUID();
    await sql`insert into users ${sql({ id, email, name: "Pat Promoted", role: "User", status: "active" })}`;

    await open(page, `/admin/users/${id}`);
    await field(page, "Role").selectOption("Admin");
    await page.getByRole("button", { name: "Save Role" }).click();
    const confirm = page.getByRole("dialog");
    await confirm.locator("input[type=password]").fill(TEST_USERS.dev.password);
    await confirm.getByRole("button", { name: "Confirm" }).click();
    await expect(confirm).toBeHidden();

    await open(page, "/admin/users");
    await expect(page.getByRole("row", { name: email })).toContainText("Admin");
  });

  test("a feature flag changes what staff see", async ({ page, sql }) => {
    await withLock(sql, "e2e-flag-display_version_header", async () => {
      const account = page.getByRole("button", { name: /dev@staff\.example/ });
      const version = page.getByText("v0.0.0-e2e").first();
      const flip = async () => {
        await open(page, "/settings");
        await page.getByRole("button", { name: "Developer", exact: true }).click();
        await page
          .getByRole("heading", { name: "Display Version in Header" })
          .locator("xpath=ancestor::div[2]")
          .getByRole("button")
          .click();
        await saved(page, () => page.getByRole("button", { name: "Save Changes" }).click());
      };

      await open(page, "/");
      await account.click();
      await expect(version).toBeHidden();
      try {
        await flip();
        await open(page, "/");
        await account.click();
        await expect(version).toBeVisible();
      } finally {
        await sql`update feature_flags set enabled = false where key = 'display_version_header'`;
      }
      await open(page, "/");
      await account.click();
      await expect(version).toBeHidden();
    });
  });
});

test("a User-role login is not offered the admin console and is sent away from it", async ({ page }) => {
  await open(page, "/");
  await page.getByRole("button", { name: /user@staff\.example/ }).click();
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
  await expect(page.getByRole("link", { name: /admin/i })).toBeHidden();

  for (const path of ["/admin", "/admin/users", "/admin/email", "/admin/stripe"]) {
    await open(page, path);
    await expect(page).toHaveURL(/:\d+\/$/);
  }
  await open(page, "/settings");
  await expect(page.getByRole("button", { name: "Preferences" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Admin|Developer)$/ })).toBeHidden();
});
