import { BOUNCING_DOMAIN } from "../../app/test/mocks/handlers";
import { letEmailLimitsPass, seedCustomer, seedQuote } from "../support/data";
import { HYDRATION_BUG, expect, open, test } from "../support/fixtures";
import { card, sendQuote } from "../support/ui";

// The trace recorder adds a script to the sandboxed email preview, which refuses it.
test.use({ allowedErrors: [new RegExp(`${HYDRATION_BUG.source}|Blocked script execution in 'about:srcdoc'`)] });

test("a quote Postmark refuses to deliver is not marked sent, and staff can see why", async ({
  page,
  sql,
  outbox,
  unique,
}) => {
  test.slow();
  const email = `${unique("gone").replace(" ", "-")}@${BOUNCING_DOMAIN}`;
  const customer = await seedCustomer(sql, { name: unique("Dead Mailbox"), email });
  const quote = await seedQuote(sql, { customer });

  await letEmailLimitsPass(sql);
  await open(page, `/quotes/${quote.id}`);
  await sendQuote(page);
  await outbox.waitFor("postmark", email);
  await expect
    .poll(async () => (await sql`select status from sent_emails where ${email} = any(to_addresses)`)[0]?.status)
    .toBe("failed");

  await open(page, `/quotes/${quote.id}`);
  await expect(card(page, "Quote Status")).toContainText("Draft");
  await expect(page.getByRole("button", { name: "Send Quote" })).toBeEnabled();

  await page.getByRole("link", { name: /^Email, \d+ unread/ }).click();
  const failure = page.getByRole("button", { name: new RegExp(`Failed .*${email}`) });
  await failure.click();
  await expect(page.getByText(/Recipient is inactive/)).toBeVisible();
});
