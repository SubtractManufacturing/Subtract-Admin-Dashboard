/**
 * Authorization seam: `authorize(actor, action, resource?)`.
 *
 * Interface: pure and synchronous, deny-by-default. An action must be in the
 * registry, the actor must be one the policy knows, and (when given) the
 * resource must be the type the action targets. Anything else is a denial with
 * a machine-readable reason.
 *
 * Staff permissions follow global roles. Vendors need an assignment or an open posting.
 */
import type { UserRole } from "~/lib/db/schema";

export type Actor =
  | {
      kind: "staff";
      userId: string;
      email: string;
      name: string | null;
      role: UserRole;
    }
  /**
   * Someone acting for one vendor account, resolved per request. `source` says
   * whether `userId` is a real portal member or staff using the Dev preview.
   */
  | {
      kind: "vendor";
      source: "portal" | "staff";
      userId: string;
      email: string;
      vendorAccountId: string;
    }
  /** Placeholder for other portal users. Nothing grants it anything yet. */
  | { kind: "external"; userId: string };

export type Resource =
  | {
      type: "attachment" | "part" | "quote-part" | "quote";
      id?: string | number;
    }
  | {
      type: "board-post";
      id: string;
      open: boolean;
      vendorAccountId: string | null;
    }
  | { type: "vendor-job"; id: string; vendorAccountId: string };
export type ResourceType = Resource["type"];

const ALL_STAFF: readonly UserRole[] = ["User", "Admin", "Dev"];
const ELEVATED_STAFF: readonly UserRole[] = ["Admin", "Dev"];

type ActionPolicy = {
  /** Global staff roles that may perform the action. */
  roles: readonly UserRole[];
  /** When present, any resource supplied must be of this type. */
  resourceType?: ResourceType;
};

const POLICY = {
  "vendor.simulate": { roles: ["Dev"] },
  "board.feedback": { roles: [], resourceType: "board-post" },
  "board.view": { roles: [], resourceType: "board-post" },
  "board.download": { roles: [], resourceType: "board-post" },
  "board.reserve": { roles: [], resourceType: "board-post" },
  "vendor.job.view": { roles: [], resourceType: "vendor-job" },
  "vendor.job.advance": { roles: [], resourceType: "vendor-job" },
  "vendor.job.report": { roles: [], resourceType: "vendor-job" },
  "vendor.file.download": { roles: [], resourceType: "vendor-job" },
  "vendor.file.upload": { roles: [], resourceType: "vendor-job" },
  "app.access": { roles: ALL_STAFF },
  "download.attachment": { roles: ALL_STAFF, resourceType: "attachment" },
  "download.part": { roles: ALL_STAFF, resourceType: "part" },
  "download.quote-part": { roles: ALL_STAFF, resourceType: "quote-part" },
  "download.quote": { roles: ALL_STAFF, resourceType: "quote" },
  "download.mesh": { roles: ALL_STAFF, resourceType: "part" },
  "export.customers": { roles: ELEVATED_STAFF },
  "export.vendors": { roles: ELEVATED_STAFF },
  // Staged cutover to Organizations (ADR-0014): the status page with Check and
  // the review list, running Sync, and saving a review.
  "organization.merge": { roles: ELEVATED_STAFF },
  "contact.merge": { roles: ELEVATED_STAFF },
  "customer-match-review.resolve": { roles: ELEVATED_STAFF },
  "cutover.switch": { roles: ELEVATED_STAFF },
  "cutover.unlock": { roles: ELEVATED_STAFF },
  "cutover.view": { roles: ELEVATED_STAFF },
  "cutover.sync": { roles: ELEVATED_STAFF },
  "cutover.transfer": { roles: ELEVATED_STAFF },
  "cutover.review": { roles: ELEVATED_STAFF },
  "cutover.groups": { roles: ELEVATED_STAFF },
} as const satisfies Record<string, ActionPolicy>;

export type Action = keyof typeof POLICY;

export const ACTIONS = Object.keys(POLICY) as Action[];

export type DenyReason =
  | "unknown_action"
  | "not_staff"
  | "role_not_permitted"
  | "resource_mismatch";

export type Decision =
  | { allowed: true }
  | { allowed: false; reason: DenyReason };

const deny = (reason: DenyReason): Decision => ({ allowed: false, reason });

/** Staff actions support capability-only checks. Vendor actions require a job. */
export function authorize(
  actor: Actor,
  action: Action,
  resource?: Resource,
): Decision {
  if (!Object.prototype.hasOwnProperty.call(POLICY, action)) {
    return deny("unknown_action");
  }
  const policy: ActionPolicy = POLICY[action];

  if (policy.resourceType === "board-post" && actor?.kind === "vendor") {
    return actor.vendorAccountId &&
      actor.userId &&
      resource?.type === "board-post" &&
      resource.open === true &&
      resource.vendorAccountId === null
      ? { allowed: true }
      : deny("resource_mismatch");
  }
  if (policy.resourceType === "vendor-job" && actor?.kind === "vendor") {
    return resource?.type === "vendor-job" &&
      actor.userId &&
      actor.vendorAccountId &&
      actor.vendorAccountId === resource.vendorAccountId
      ? { allowed: true }
      : deny("resource_mismatch");
  }

  if (actor?.kind !== "staff") return deny("not_staff");
  if (!policy.roles.includes(actor.role)) return deny("role_not_permitted");

  if (resource && resource.type !== policy.resourceType) {
    return deny("resource_mismatch");
  }

  return { allowed: true };
}

/** Throws a 403 `Response` (Remix convention) when the decision is a denial. */
export function assertAuthorized(
  actor: Actor,
  action: Action,
  resource?: Resource,
): void {
  const decision = authorize(actor, action, resource);
  if (!decision.allowed) {
    throw new Response("Forbidden", { status: 403 });
  }
}
