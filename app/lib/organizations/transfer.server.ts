import { and, eq, inArray, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { db } from "../db";
import { cutoverState, cutoverReviewMarks, eventLogs } from "../db/schema";
import { createEvent } from "../events";
import {
  loadGroupsIn,
  loadRows,
  resolveGroup,
  saveGroupIn,
  GroupError,
} from "./groups.server";
import { saveLocked, type ReviewActor } from "./review.server";
import { mapLegacyNames } from "./mapping";
import {
  parties,
  partyHash,
  partyContent,
  type Tx,
} from "./transfer-rows.server";
import {
  decrypt,
  digest,
  encrypt,
  fingerprint,
  nameKeys,
  requireCondition,
  routing,
  settings,
  sign,
  site,
  TransferError,
  type Bundle,
  type Entry,
  type Names,
  type Plan,
} from "./transfer-format.server";

const namesOf = (p: Names) => ({
  displayName: p.displayName,
  companyName: p.companyName,
  contactName: p.contactName,
});
const sameNames = (a: Names, b: Names) => nameKeys.every((k) => a[k] === b[k]);
const readOnly = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

async function state(tx: Tx, write = false) {
  const query = tx.select().from(cutoverState).where(eq(cutoverState.id, 1));
  const [stage] = await (write ? query.for("update") : query);
  requireCondition(
    stage?.stage === "shadow" && !stage.maintenanceGate,
    "Transfer requires Shadow with maintenance off.",
  );
  if (write) {
    // Exclude concurrent legacy writes and new rows, including inserts without a mark.
    await tx.execute(sql`lock table customers, vendors, customer_email_aliases, cutover_review_marks,
 planned_merges, planned_merge_members in share row exclusive mode`);
  }
  const rows = [
    ...(await parties(tx, "customer")),
    ...(await parties(tx, "vendor")),
  ];
  const marks = await tx
    .select()
    .from(cutoverReviewMarks)
    .orderBy(cutoverReviewMarks.legacyType, cutoverReviewMarks.legacyId);
  const groups = await loadGroupsIn(tx);
  const events = await tx
    .select({ type: eventLogs.eventType, metadata: eventLogs.metadata })
    .from(eventLogs)
    .where(
      and(
        eq(eventLogs.entityType, "system"),
        eq(eventLogs.entityId, "cutover"),
        inArray(eventLogs.eventType, [
          "cutover_review_edit",
          "cutover_transfer",
        ]),
      ),
    )
    .orderBy(eventLogs.createdAt, eventLogs.id);
  const edits = new Map<
    string,
    { before: string; after: string; broken: boolean }
  >();
  const receipts = new Set<string>();
  for (const e of events) {
    const m = e.metadata as Record<string, unknown> | null;
    if (!m) continue;
    if (e.type === "cutover_transfer") {
      if (Array.isArray(m.receipts))
        for (const value of m.receipts)
          if (typeof value === "string") receipts.add(value);
    } else if (
      typeof m.key === "string" &&
      typeof m.before === "string" &&
      typeof m.after === "string"
    ) {
      const prior = edits.get(m.key);
      edits.set(m.key, {
        before: prior?.before ?? m.before,
        after: m.after,
        broken: !!prior && (prior.broken || prior.after !== m.before),
      });
    }
  }
  return {
    rows,
    marks: new Map(marks.map((m) => [m.legacyType + ":" + m.legacyId, m])),
    groups,
    edits,
    receipts,
    version: digest(
      JSON.stringify([stage, rows, marks, groups.plans, [...receipts]]),
    ),
  };
}
type State = Awaited<ReturnType<typeof state>>;
type LocalPlan = State["groups"]["plans"][number];
function groupDecision(p: LocalPlan): Plan {
  return {
    keys: p.keys,
    survivor: p.survivor,
    sources: p.sources,
    contacts: p.contacts,
    note: p.note,
    status: p.status as Plan["status"],
    approval:
      p.approvedBy && p.approvedAt
        ? { by: p.approvedBy, at: p.approvedAt }
        : null,
  };
}
export async function exportReviews(target: string) {
  const { here } = settings();
  requireCondition(
    site.safeParse(target).success,
    "Enter the exact destination project reference or local identifier.",
  );
  return db.transaction(async (tx) => {
    const s = await state(tx);
    const rows = s.rows
      .filter((p) => !p.archived)
      .map((p): Entry => {
        const m = s.marks.get(p.key),
          edit = s.edits.get(p.key);
        const reason = !m
          ? "no review"
          : m.resultFingerprint !== fingerprint(p)
            ? "stale approval"
            : edit && (edit.broken || edit.after !== partyHash(p))
              ? "source changed"
              : null;
        return {
          key: p.key,
          expected: edit?.before ?? partyHash(p),
          content: partyContent(p),
          final: namesOf(p),
          status: !m ? "unreviewed" : reason ? "hold" : "review",
          reason,
          mark: m ? { by: m.reviewedBy, at: m.reviewedAt.toISOString() } : null,
          result: m?.resultFingerprint ?? null,
        };
      });
    return encrypt({
      version: 1,
      format: "shadow",
      source: here,
      target,
      exportedAt: new Date().toISOString(),
      rows,
      groups: s.groups.plans.map(groupDecision),
    });
  }, readOnly);
}

function decide(b: Bundle, s: State) {
  const legacy = b.format === "dpapi-v1";
  const local = new Map(s.rows.map((r) => [r.key, r]));
  const source = new Map(b.rows.map((r) => [r.key, r]));
  const reserved = new Set(s.groups.plans.flatMap((g) => g.keys));
  const receipt = (item: Entry | Plan) =>
    digest(JSON.stringify([b.source, item]));
  const rows = b.rows.map((r) => {
    const p = local.get(r.key),
      mark = s.marks.get(r.key);
    const before = p ? namesOf(p) : null;
    const changes = Object.fromEntries(
      nameKeys
        .filter((k) => before?.[k] !== r.final[k])
        .map((k) => [k, r.final[k]]),
    );
    const changed = Object.keys(changes).length > 0;
    const status = () => {
      if (r.status === "hold") return "held";
      if (!p) return "missing";
      if (p.archived) return "archived";
      if (partyContent(p, legacy) !== r.content)
        return "identity or data conflict";
      if (r.status === "unreviewed")
        return !changed && partyHash(p, legacy) === r.expected && !mark
          ? "unreviewed"
          : "stale";
      if (mark) {
        if (!changed && mark.resultFingerprint === r.result)
          return s.receipts.has(receipt(r))
            ? "already applied"
            : "independently reviewed";
        return "review conflict";
      }
      if (s.receipts.has(receipt(r))) return "previously undone";
      if (partyHash(p, legacy) !== r.expected) return "stale";
      if (changed && reserved.has(r.key)) return "plan conflict";
      for (const k of nameKeys) {
        const value = r.final[k];
        if (
          k in changes &&
          value !== null &&
          (!value.trim() || value.trim() !== value)
        )
          return "invalid correction";
      }
      return changed ? "correct" : "approve";
    };
    return {
      key: r.key,
      before,
      after: r.final,
      changes,
      status: status(),
      reason: r.reason,
      receipt: receipt(r),
    };
  });
  const arrivals = s.rows
    .filter((p) => !p.archived && !source.has(p.key))
    .map((p) => ({ key: p.key, name: p.displayName }));
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const eligible = rows.filter((r) =>
    ["correct", "approve"].includes(r.status),
  );
  const projected = new Map(
    s.groups.rows.map((row) => {
      const n = byKey.get(row.key)?.after;
      if (!n) return [row.key, row] as const;
      const mapped = mapLegacyNames(n);
      return [
        row.key,
        {
          ...row,
          ...n,
          name: mapped.organizationName,
          kind: mapped.kind,
          person: mapped.contactName,
        },
      ] as const;
    }),
  );
  const groups = b.groups.map((g) => {
    const matches = s.groups.plans.filter((p) =>
      p.keys.some((k) => g.keys.includes(k)),
    );
    const status = () => {
      if (g.status === "Needs review") return "stale plan";
      if (
        g.keys.some(
          (k) =>
            ![
              "correct",
              "approve",
              "already applied",
              "independently reviewed",
              "unreviewed",
            ].includes(byKey.get(k)?.status ?? ""),
        )
      )
        return "member conflict";
      if (matches.length) {
        const prior = groupDecision(matches[0]);
        if (
          matches.length === 1 &&
          isDeepStrictEqual(
            { ...prior, approval: null },
            { ...g, approval: null },
          )
        )
          return "already present";
        return "plan conflict";
      }
      if (s.receipts.has(receipt(g))) return "previously removed";
      try {
        const members = g.keys.map((k) => projected.get(k)!);
        const resolved = resolveGroup(members, {
          ...g,
          intent: g.status === "Approved" ? "approve" : "draft",
        });
        if (!isDeepStrictEqual(resolved, g.sources)) return "choices changed";
      } catch (e) {
        if (e instanceof GroupError) return "invalid choices";
        throw e;
      }
      return g.status === "Approved" ? "approve group" : "save draft";
    };
    return {
      plan: g,
      status: status(),
      existing: matches.map(groupDecision),
      receipt: receipt(g),
    };
  });
  const plans = groups.filter((g) =>
    ["approve group", "save draft"].includes(g.status),
  );
  const counts: Record<string, number> = { new: arrivals.length };
  for (const item of [...rows, ...groups])
    counts[item.status] = (counts[item.status] ?? 0) + 1;
  return { rows, arrivals, groups, counts, eligible, plans };
}

export async function transfer(
  file: Buffer,
  actor: ReviewActor,
  confirmation?: { token: string; destination: string },
) {
  const { here } = settings();
  const b = decrypt(file);
  const mode = routing(b.target, here);
  const fileHash = digest(file);
  return db.transaction(
    async (tx) => {
      if (confirmation) await tx.execute(sql`set local lock_timeout='2s'`);
      const s = await state(tx, !!confirmation);
      const { eligible, plans, ...report } = decide(b, s);
      const token = sign([
        fileHash,
        actor.userId,
        here,
        mode,
        s.version,
        report,
      ]);
      const result = {
        ...report,
        token,
        here,
        mode,
        source: b.source,
        target: b.target,
        exportedAt: b.exportedAt,
        eligible: eligible.length + plans.length,
        applied: false,
      };
      if (!confirmation) return result;
      requireCondition(
        confirmation.destination === here && confirmation.token === token,
        "Destination or preview changed. Preview the file again.",
      );
      if (!result.eligible) return result;
      const entries = new Map(b.rows.map((r) => [r.key, r]));
      for (const item of eligible) {
        const [type, id] = item.key.split(":");
        const saved = await saveLocked(
          tx,
          {
            type: type === "customer" ? "customer" : "vendor",
            id: Number(id),
            seen: item.before!,
            changes: item.changes,
          },
          actor,
        );
        requireCondition(
          sameNames(saved.row, item.after),
          "The reviewed result changed. Nothing was imported.",
        );
      }
      const members = new Map((await loadRows(tx)).map((r) => [r.key, r]));
      for (const row of eligible) {
        const actual = members.get(row.key);
        requireCondition(
          actual && sameNames(actual, row.after),
          "Stored names differ from the proposal. Nothing was imported.",
        );
      }
      for (const { plan: g } of plans) {
        await saveGroupIn(
          tx,
          {
            intent: g.status === "Approved" ? "approve" : "draft",
            plan: null,
            survivor: g.survivor,
            members: g.keys.map((key) => ({
              key,
              fingerprint: members.get(key)!.fingerprint,
            })),
            sources: g.sources,
            contacts: g.contacts,
            note: g.note,
          },
          actor.userId,
        );
      }
      await createEvent(
        {
          entityType: "system",
          entityId: "cutover",
          eventType: "cutover_transfer",
          eventCategory: "system",
          title: "Shadow reviews imported",
          description: `Applied ${eligible.length} reviews and ${plans.length} group plans.`,
          userId: actor.userId,
          userEmail: actor.email ?? undefined,
          metadata: {
            source: b.source,
            exportedAt: b.exportedAt,
            mode,
            fileHash,
            receipts: [...eligible, ...plans].map((i) => i.receipt),
            reviews: eligible.map((r) => ({
              key: r.key,
              sourceReview: entries.get(r.key)!.mark,
            })),
            groups: plans.map(({ plan }) => ({
              keys: plan.keys,
              sourceApproval: plan.approval,
            })),
          },
        },
        tx,
      );
      return { ...result, applied: true };
    },
    confirmation ? undefined : readOnly,
  );
}
export { TransferError };
