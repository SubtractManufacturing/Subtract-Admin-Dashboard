import { GateError, lockStage } from "./stage.server";
import type { Tx } from "./snapshot.server";

export async function writeStage(tx: Tx) {
  const state = await lockStage(tx, "share");
  if (state.maintenanceGate || state.stage === "shadow")
    throw new GateError("Maintenance in progress");
  return state.stage;
}

export async function unlockedWrite(tx: Tx) {
  if ((await writeStage(tx)) !== "unlocked")
    throw new GateError("Locked until Unlock");
}
