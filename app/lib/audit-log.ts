import { db } from "./db";
import { loginAuditLogs, type NewLoginAuditLog } from "./db/schema";

export async function createLoginAuditLog(data: Omit<NewLoginAuditLog, "id" | "createdAt">) {
  try {
    const [log] = await db.insert(loginAuditLogs).values(data).returning();
    return log;
  } catch (error) {
    // Log error but don't throw - audit logs should not break authentication
    console.error("Failed to create audit log:", error);
    return null;
  }
}
