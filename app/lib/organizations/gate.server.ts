import { eq } from "drizzle-orm";
import { db } from "../db";
import { cutoverState } from "../db/schema";

export async function trafficOpen() {
  const [state] = await db
    .select()
    .from(cutoverState)
    .where(eq(cutoverState.id, 1));
  return (
    (state?.stage === "switch" || state?.stage === "unlocked") &&
    !state.maintenanceGate
  );
}

export async function requireTraffic() {
  if (!(await trafficOpen())) {
    throw new Response("Maintenance in progress. Please try again later.", {
      status: 503,
      headers: { "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
}

export async function isUnlocked() {
  const [state] = await db
    .select()
    .from(cutoverState)
    .where(eq(cutoverState.id, 1));
  return state?.stage === "unlocked" && !state.maintenanceGate;
}

export async function requireUnlocked() {
  if (!(await isUnlocked()))
    throw new Response("Locked until Unlock", { status: 409 });
}
