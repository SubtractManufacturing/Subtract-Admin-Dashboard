import { json, type ActionFunctionArgs } from "@remix-run/node";
import { z } from "zod";
import { requireAuth, withAuthHeaders } from "~/lib/auth.server";
import { requireUnlocked } from "~/lib/organizations/gate.server";
import {
  resolveAddressReview,
  saveTransactionAddress,
  TransactionAddressError,
} from "~/lib/transaction-addresses.server";

const target = z.object({
  type: z.enum(["order", "quote"]),
  id: z.coerce.number().int().positive(),
  accountId: z.string().uuid(),
});
const selection = target.extend({ role: z.enum(["shipping", "billing"]) });
const field = z.string().trim().max(300).transform(value => value || null);
const mutation = z.discriminatedUnion("intent", [
  selection.extend({ intent: z.literal("saved"), addressId: z.string().uuid() }),
  selection.extend({
    intent: z.literal("oneOff"),
    line1: z.string().trim().min(1).max(300),
    line2: field, city: field, state: field, postalCode: field,
    country: z.string().trim().min(1).max(100),
  }),
  target.extend({
    intent: z.literal("review"),
    reviewId: z.string().min(1).max(100),
    decision: z.enum(["makeDefault", "once", "useLast", "useDefault"]),
  }),
]);

export async function action({ request }: ActionFunctionArgs) {
  const { headers } = await requireAuth(request);
  await requireUnlocked();
  const parsed = mutation.safeParse(Object.fromEntries(await request.formData()));
  if (!parsed.success) {
    return withAuthHeaders(json({ error: "Check the address and try again." }, { status: 400 }), headers);
  }
  const input = parsed.data;
  const { type, id, accountId } = input;
  try {
    if (input.intent === "review") {
      await resolveAddressReview(type, id, input.reviewId, input.decision, accountId);
    } else if (input.intent === "saved") {
      await saveTransactionAddress(type, id, input.role, input.addressId, accountId);
    } else {
      const { role, line1, line2, city, state, postalCode, country } = input;
      await saveTransactionAddress(type, id, role, { line1, line2, city, state, postalCode, country }, accountId);
    }
    return withAuthHeaders(json({ ok: true }), headers);
  } catch (error) {
    if (!(error instanceof TransactionAddressError)) throw error;
    return withAuthHeaders(json({ error: error.message }, { status: 409 }), headers);
  }
}
