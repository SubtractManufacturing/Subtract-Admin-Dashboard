/**
 * Tracking numbers and shipping. "Ship order" is the only way an Order reaches
 * Shipped, and it requires a tracking number unless explicitly overridden.
 */
import { json } from "@remix-run/node";
import { badRequest, ok, type IntentTable } from "~/lib/route-actions/core";
import type { OrderCtx } from "../context";
import type { OrderDeps } from "../ports";
import { parseTrackingChanges } from "../tracking-form";

type Ctx = OrderCtx<Pick<OrderDeps, "orders" | "tracking">>;

const failure = (error: unknown, fallback: string) =>
  json({ error: error instanceof Error ? error.message : fallback }, { status: 400 });

export const trackingIntents: IntentTable<Ctx> = {
  async manageTrackingNumbers(ctx, formData) {
    if (ctx.order.status === "Archived") {
      return badRequest("Archived orders cannot be updated");
    }
    try {
      await ctx.deps.tracking.apply(ctx.order.id, parseTrackingChanges(formData), ctx.actor);
      return ok();
    } catch (error) {
      return failure(error, "Failed to update tracking numbers");
    }
  },

  async shipOrder(ctx, formData) {
    if (ctx.order.status === "Archived") {
      return badRequest("Archived orders cannot be shipped");
    }
    if (ctx.order.status !== "In_Inspection") {
      return badRequest("Only orders in inspection can be moved to shipped");
    }

    try {
      const changes = parseTrackingChanges(formData);
      const skipTrackingOverride = formData.get("skipTrackingOverride") === "true";

      if (
        !skipTrackingOverride &&
        !(await ctx.deps.tracking.willHaveAfterChanges(
          ctx.order.id,
          changes.deletedIds,
          changes.updated,
          changes.added,
        ))
      ) {
        return badRequest(
          "Add at least one tracking number before shipping this order, or use the override.",
        );
      }

      await ctx.deps.tracking.apply(ctx.order.id, changes, ctx.actor);
      await ctx.deps.orders.update(ctx.order.id, { status: "Shipped" }, ctx.actor);
      return ok();
    } catch (error) {
      return failure(error, "Failed to ship order");
    }
  },
};
