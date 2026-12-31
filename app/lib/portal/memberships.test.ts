import { beforeEach, expect, it, vi } from "vitest";
import { sendPostmarkTransactionalEmail } from "~/lib/email/postmark.server";
import { testUuid } from "~/test/ids";
import {
  acceptPortalInvite,
  cancelPortalInvite,
  getPortalInvite,
  hasPortalInvite,
  invitePortalUser,
  listPortalAccounts,
  listPortalInvitations,
  listPortalMemberships,
  loadPortalAccount,
  reissuePortalInvite,
  requireActiveMembership,
  revokePortalMembership,
  setPortalSuspended,
  suspendForMerge,
} from "./memberships.server";

// Real Drizzle SQL against scripted results. No database or email is reachable.
const { query, env, permissionProblem } = vi.hoisted(() => ({
  query: vi.fn(),
  permissionProblem: vi.fn(async (): Promise<string | null> => null),
  env: {} as Record<string, string | undefined>,
}));
vi.mock("./readiness.server", () => ({ portalProblem: permissionProblem }));
vi.mock("~/lib/env.server", () => ({ getEnv: (name: string) => env[name] }));
vi.mock("~/lib/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  const db = drizzle(query);
  const transaction = async (run: (tx: unknown) => unknown) => {
    query("begin", []);
    try {
      const result = await run(db);
      query("commit", []);
      return result;
    } catch (error) {
      query("rollback", []);
      throw error;
    }
  };
  return { db: Object.assign(db, { transaction }) };
});
vi.mock("~/lib/email/postmark.server", () => ({
  sendPostmarkTransactionalEmail: vi.fn(async () => "message"),
  hasPostmarkToken: () => settings.token,
}));
vi.mock("~/lib/featureFlags", () => ({
  isOutboundEmailEnabled: async () => settings.enabled,
}));
vi.mock("~/lib/email/templates.server", () => ({
  getEmailSettings: async () => ({ recipientOverride: settings.override }),
}));

const settings: { enabled: boolean; token: boolean; override: string | null } = {
  enabled: true,
  token: true,
  override: null,
};
const send = vi.mocked(sendPostmarkTransactionalEmail);
const accountId = testUuid(1);
const organizationId = testUuid(8);
const inviteId = testUuid(2);
const memberId = testUuid(3);
const staff = { userId: "staff-1", email: "admin@example.org" };
const lee = { userId: "portal-lee", email: "Lee@Example.org" };
const now = "2026-12-01 10:00:00.000";
const future = "2999-01-01 00:00:00.000";
const live = [accountId, "North Mill", "vendor"];
const locked = [...live, false, false, null];
const invite = [...live, inviteId, "lee@example.org", future];
const sender = [1, "portal@example.org", "Subtract", null, true, false, now, now, null];

/** Results for each kind of statement, in the order they are used. */
const results: Record<string, unknown[][][]> = {};
function when(pattern: string, ...rows: unknown[][]) {
  (results[pattern] ??= []).push(rows);
}
const LOCK = "for no key update";
const ORGANIZATION = 'from "organizations"';
const FIND = 'from "portal_invitations" inner join "accounts"';
const CANCEL = 'update "portal_invitations" set "canceled_at"';
const ORDERS = 'from "orders"';

function sql(pattern: string) {
  return query.mock.calls.filter(([text]) => text.includes(pattern));
}
function order(...patterns: string[]) {
  const texts = query.mock.calls.map(([text]) => text as string);
  const found = patterns.map((pattern) => texts.findIndex((text) => text.includes(pattern)));
  expect(found).not.toContain(-1);
  expect(found).toEqual([...found].sort((a, b) => a - b));
}
const audit = () => sql('insert into "portal_access_changes"').map(([, params]) => params);

beforeEach(() => {
  vi.clearAllMocks();
  send.mockResolvedValue("message");
  settings.enabled = true;
  settings.token = true;
  settings.override = null;
  for (const key of Object.keys(results)) delete results[key];
  env.PORTAL_ORIGIN = "https://portal.example.org";
  env.PUBLIC_APP_URL = "https://staff.example.org";
  query.mockImplementation((text: string) => {
    const key = Object.keys(results).find((pattern) => text.includes(pattern) && results[pattern].length);
    return Promise.resolve({ rows: key ? results[key].shift() : [] });
  });
  when('from "email_identities"', sender);
  when('from "email_identities"', sender);
  for (let i = 0; i < 4; i++) when(ORGANIZATION, [organizationId]);
});

const LIVE = [
  '"portal_memberships"."revoked_at" is null',
  '"accounts"."is_archived" = ',
  '"accounts"."portal_suspended_at" is null',
  '"organizations"."is_archived" = ',
];

it("checks every live condition, locking only inside a write", async () => {
  const { db } = await import("~/lib/db");
  when('from "accounts"', live);
  when('from "accounts"', live);
  const expected = { accountId, name: "North Mill", type: "vendor" };
  expect(await requireActiveMembership(lee.userId, accountId)).toEqual(expected);
  expect(await requireActiveMembership(lee.userId, accountId, db)).toEqual(expected);
  await listPortalMemberships(lee.userId);
  const [read, organization, write, list] = query.mock.calls;
  for (const condition of LIVE) {
    for (const [text] of [read, write, list]) expect(text).toContain(condition);
  }
  expect(read[1]).toEqual([lee.userId, accountId, false, false]);
  expect(read[0]).not.toContain(" for ");
  // The organization locks first, as in a merge, and pins the account to it.
  expect(organization[0]).toMatch(/from "organizations" .* for share$/);
  expect(write[0]).toMatch(/"organization_id" = .* for share of "accounts", "portal_memberships"$/);
  expect(write[1]).toEqual([lee.userId, accountId, organizationId, false, false]);
  expect(list[1]).toEqual([lee.userId, false, false]);
});

it.each(["not-a-uuid", "", accountId])("gives the same 403 for %s", async (id) => {
  await expect(requireActiveMembership(lee.userId, id)).rejects.toMatchObject({ status: 403 });
  await expect(requireActiveMembership("", id)).rejects.toMatchObject({ status: 403 });
});

it("emails a one-time link and stores only its hash", async () => {
  when(LOCK, locked);
  when('insert into "portal_invitations"', [inviteId]);
  await invitePortalUser(staff, accountId, " LEE@example.org ");
  expect(send).toHaveBeenCalledOnce();
  const message = send.mock.calls[0][0];
  expect(message).toMatchObject({ toAddresses: ["lee@example.org"], disableLinkTracking: true });
  expect(message).not.toHaveProperty("globalBcc");
  const token = /https:\/\/portal\.example\.org\/portal\/invite#token=([\w-]{43})/.exec(message.textBody)![1];
  expect(message.htmlBody).toContain(token);
  expect(JSON.stringify(query.mock.calls)).not.toContain(token);
  expect(audit()).toEqual([[accountId, "invited", staff.userId, staff.email, "lee@example.org"]]);
  order("begin", ORGANIZATION, LOCK, CANCEL, 'insert into "portal_invitations"', "commit", 'set "sent_at"');

  // The stored hash is what the emailed token looks up.
  when(FIND, invite);
  expect(await getPortalInvite(token)).toEqual({
    accountId, name: "North Mill", type: "vendor", email: "lee@example.org",
  });
  const inserted = sql('insert into "portal_invitations"')[0][1];
  expect(inserted).toContain(sql(FIND)[0][1][0]);
});

it("shows a business name literally in the email", async () => {
  when(LOCK, [accountId, "[Pay](https://bad.test) <b>Co</b>", "vendor", false, false, null]);
  when('insert into "portal_invitations"', [inviteId]);
  await invitePortalUser(staff, accountId, "lee@example.org");
  const { htmlBody, textBody } = send.mock.calls[0][0];
  expect(htmlBody).not.toMatch(/href="https:\/\/bad|<b>/);
  expect(textBody).toContain("[Pay](https://bad.test) <b>Co</b>");
});

it("escapes Markdown without marking up other punctuation", async () => {
  const name = "Lee’s “Best” Café–Mill & Co. *1* _x_ `y` #2 <i> \\ 株式会社。";
  when(LOCK, [accountId, name, "vendor", false, false, null]);
  when('insert into "portal_invitations"', [inviteId]);
  await invitePortalUser(staff, accountId, "lee.o'neil+shop@example.org");
  const { textBody, subject } = send.mock.calls[0][0];
  expect(textBody).toContain(name);
  expect(textBody).toContain("only for lee.o'neil+shop@example.org.");
  expect(subject).toContain(name);
});

it.each(["lee", "a@b.co,c@d.co", "a@b.co;c@d.co", "a b@c.co", ""])(
  "refuses the address %j",
  async (email) => {
    await expect(invitePortalUser(staff, accountId, email)).rejects.toThrow("valid email");
    expect(query).not.toHaveBeenCalled();
  },
);

it("finds only an invitation that can be accepted now", async () => {
  expect(await hasPortalInvite("lee@example.org")).toBe(false);
  when(FIND, [inviteId]);
  expect(await hasPortalInvite("lee@example.org")).toBe(true);
  const [text, params] = query.mock.calls[0];
  for (const condition of [
    ...LIVE.slice(1),
    '"portal_invitations"."accepted_at" is null',
    '"portal_invitations"."canceled_at" is null',
    '"portal_invitations"."expires_at" > ',
  ])
    expect(text).toContain(condition);
  expect(params[0]).toBe("lee@example.org");
});

it("changes nothing when email or the portal is not ready", async () => {
  settings.override = "qa@example.org";
  await expect(invitePortalUser(staff, accountId, "lee@example.org")).rejects.toThrow("override");
  settings.override = null;
  settings.enabled = false;
  await expect(invitePortalUser(staff, accountId, "lee@example.org")).rejects.toThrow("turned off");
  settings.enabled = true;
  for (const url of [undefined, "", "staff.example.org"]) {
    env.PUBLIC_APP_URL = url;
    when('select "email" from "portal_invitations"', ["lee@example.org"]);
    await expect(reissuePortalInvite(staff, accountId, inviteId)).rejects.toThrow("PUBLIC_APP_URL");
  }
  env.PUBLIC_APP_URL = "https://staff.example.org";
  settings.token = false;
  when('select "email" from "portal_invitations"', ["lee@example.org"]);
  await expect(reissuePortalInvite(staff, accountId, inviteId)).rejects.toThrow("POSTMARK_SERVER_TOKEN");
  settings.token = true;
  env.PORTAL_ORIGIN = "";
  await expect(invitePortalUser(staff, accountId, "lee@example.org")).rejects.toThrow("disabled");
  expect(sql("begin")).toEqual([]);
  expect(send).not.toHaveBeenCalled();
});

it("sends no invitation while the database keeps the portal closed, but still revokes", async () => {
  permissionProblem.mockResolvedValue("Closed.");
  try {
    when('select "email" from "portal_invitations"', ["lee@example.org"]);
    for (const attempt of [
      invitePortalUser(staff, accountId, "lee@example.org"),
      reissuePortalInvite(staff, accountId, inviteId),
    ])
      await expect(attempt).rejects.toThrow("Closed. Then restart the app.");
    expect(sql("begin")).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    when(LOCK, locked);
    when('update "portal_memberships"', ["lee@example.org"]);
    await revokePortalMembership(staff, accountId, memberId);
    expect(sql("commit")).toHaveLength(1);
  } finally {
    permissionProblem.mockResolvedValue(null);
  }
});

it("sends to a local inbox without Postmark", async () => {
  Object.assign(env, { PORTAL_ORIGIN: "http://portal.localhost:3000", PORTAL_DEV_MAILBOX_URL: "http://127.0.0.1:8025", SUPABASE_URL: "http://127.0.0.1:54321" });
  Object.assign(settings, { token: false, enabled: false });
  const inbox = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  when(LOCK, locked);
  when('insert into "portal_invitations"', [inviteId]);
  try {
    await invitePortalUser(staff, accountId, "lee@example.org");
    expect(inbox).toHaveBeenCalledOnce();
    expect(String(inbox.mock.calls[0][1]!.body)).toContain("http://portal.localhost:3000/portal/invite#token=");
    expect(send).not.toHaveBeenCalled();
  } finally {
    inbox.mockRestore();
    delete env.PORTAL_DEV_MAILBOX_URL;
  }
});

it.each([
  ["archived", [...live, true, false, null]],
  ["archived", [...live, false, true, null]],
  ["Restore", [...live, false, false, now]],
])("refuses to invite to an unusable account (%s)", async (reason, account) => {
  when(LOCK, account);
  await expect(invitePortalUser(staff, accountId, "lee@example.org")).rejects.toThrow(reason);
  expect(sql("insert into")).toEqual([]);
  expect(send).not.toHaveBeenCalled();
});

it("refuses someone who already has access", async () => {
  when(LOCK, locked);
  when('from "portal_memberships"', [memberId]);
  await expect(invitePortalUser(staff, accountId, "lee@example.org")).rejects.toThrow("already has access");
  expect(sql("rollback")).toHaveLength(1);
});

it("does not log or return the link when sending fails", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  when(LOCK, locked);
  when('insert into "portal_invitations"', [inviteId]);
  send.mockImplementationOnce(async (input) => {
    throw new Error("Postmark 422 " + input.textBody);
  });
  const error = await invitePortalUser(staff, accountId, "lee@example.org").catch((e) => e);
  expect(error.message).toContain("could not confirm");
  expect(String(error.message) + JSON.stringify(log.mock.calls)).not.toContain("token=");
  expect(sql('set "sent_at"')).toEqual([]);
  log.mockRestore();
});

it("reissues by canceling the old link in the same transaction", async () => {
  when('select "email" from "portal_invitations"', ["lee@example.org"]);
  when(LOCK, locked);
  when(CANCEL, [inviteId]);
  when('insert into "portal_invitations"', [testUuid(4)]);
  await reissuePortalInvite(staff, accountId, inviteId);
  order("begin", LOCK, CANCEL, 'insert into "portal_invitations"', "commit");
  expect(audit()[0]).toContain("reissued");
  expect(send).toHaveBeenCalledOnce();
});

it("does not reissue an invitation that was accepted meanwhile", async () => {
  when('select "email" from "portal_invitations"', ["lee@example.org"]);
  when(LOCK, locked);
  await expect(reissuePortalInvite(staff, accountId, inviteId)).rejects.toThrow("no longer open");
  expect(sql("rollback")).toHaveLength(1);
  expect(send).not.toHaveBeenCalled();
});

it("accepts under the account lock and records the person", async () => {
  when(FIND, invite);
  when(FIND, invite);
  when(LOCK, locked);
  expect(await acceptPortalInvite("token", lee)).toEqual({ accountId, name: "North Mill", type: "vendor" });
  const kinds = query.mock.calls.map(([text]) =>
    [FIND, LOCK, ORGANIZATION, 'set "accepted_at"', 'into "portal_memberships"', 'into "portal_access_changes"'].find((p) => text.includes(p)) ?? text,
  );
  expect(kinds).toEqual([
    "begin", FIND, ORGANIZATION, LOCK, FIND, 'set "accepted_at"', 'into "portal_memberships"', 'into "portal_access_changes"', "commit",
  ]);
  expect(sql('into "portal_memberships"')[0][1]).toEqual([lee.userId, accountId, "lee@example.org"]);
  expect(audit()[0]).toEqual([accountId, "accepted", lee.userId, "lee@example.org", "lee@example.org"]);
  for (const condition of ['"accepted_at" is null', '"canceled_at" is null', ...LIVE.slice(1)]) {
    expect(sql(FIND)[1][0]).toContain(condition);
  }
});

it("accepts again after a merge moves the account, but only once more", async () => {
  when(FIND, invite);
  when(LOCK);
  when(FIND, invite);
  when(LOCK, locked);
  when(FIND, invite);
  await acceptPortalInvite("token", lee);
  expect(sql("begin")).toHaveLength(2);
  expect(audit()).toHaveLength(1);

  when(FIND, invite);
  when(FIND, invite);
  await expect(acceptPortalInvite("token", lee)).rejects.toThrow("merged into another business");
  expect(sql("begin")).toHaveLength(4);
});

it.each([
  ["used, canceled or suspended before the lock", [invite], lee, 410],
  ["unknown", [], lee, 410],
  ["expired", [invite, [...live, inviteId, "lee@example.org", now]], lee, 410],
  ["another person's", [invite, invite], { userId: "sam", email: "sam@example.org" }, 403],
  ["missing an identity", [invite, invite], { userId: "", email: "lee@example.org" }, 403],
])("rejects an invitation that is %s", async (_name, found, identity, status) => {
  for (const row of found) when(FIND, row);
  when(LOCK, locked);
  await expect(acceptPortalInvite("token", identity)).rejects.toMatchObject({ status });
  expect(sql("insert into")).toEqual([]);
  expect(sql("update ").filter(([text]) => !text.startsWith("select"))).toEqual([]);
  expect(sql("rollback")).toHaveLength(1);
});

it("revokes one membership, closes its invitation and records open work", async () => {
  when(LOCK, locked);
  when('update "portal_memberships"', ["lee@example.org"]);
  when(ORDERS, ["SO-2"], ["SO-1"]);
  when('from "job_reservations"', ["SO-3"], ["SO-1"]);
  await revokePortalMembership(staff, accountId, memberId);
  const [text, params] = sql('update "portal_memberships"')[0];
  expect(text).toContain('"revoked_at" is null');
  expect(params.slice(1)).toEqual([memberId, accountId]);
  expect(sql(CANCEL)[0][1].slice(1)).toEqual([accountId, "lee@example.org"]);
  expect(audit()[0].slice(1, 5)).toEqual(["revoked", staff.userId, staff.email, "lee@example.org"]);
  expect(JSON.stringify(audit()[0][5])).toMatch(/SO-1.*SO-2.*SO-3/);
  expect(sql('update "accounts"')).toEqual([]);
  order("begin", LOCK, 'update "portal_memberships"', "commit");
});

it("refuses to revoke or cancel twice", async () => {
  when(LOCK, locked);
  await expect(revokePortalMembership(staff, accountId, memberId)).rejects.toThrow("no longer has access");
  when(LOCK, locked);
  await expect(cancelPortalInvite(staff, accountId, inviteId)).rejects.toThrow("no longer open");
  expect(audit()).toEqual([]);
});

it("suspends and restores the account without touching anyone's membership", async () => {
  when(LOCK, locked);
  await setPortalSuspended(staff, accountId, true);
  when(LOCK, [...live, false, false, now]);
  await setPortalSuspended(staff, accountId, false);
  const updates = sql('update "accounts"');
  expect(updates.map(([, params]) => params[0] === null)).toEqual([false, true]);
  expect(audit().map((params) => params[1])).toEqual(["suspended", "restored"]);
  expect(sql('update "portal_')).toEqual([]);

  // A second administrator pressing the same button changes nothing.
  when(LOCK, locked);
  await setPortalSuspended(staff, accountId, false);
  expect(audit()).toHaveLength(2);
});

it("suspends an account during a merge only when it affects someone", async () => {
  const { db } = await import("~/lib/db");
  const tx = db as unknown as Parameters<typeof suspendForMerge>[0];
  await suspendForMerge(tx, staff, accountId);
  expect(audit()).toEqual([]);
  when('update "accounts"', [accountId]);
  await suspendForMerge(tx, staff, accountId);
  expect(audit()[0]).toContain("suspended");
  expect(sql('update "accounts"')[0][0]).toMatch(
    /exists \(select .*"portal_memberships"."account_id" = "accounts"."id".*exists \(select .*"portal_invitations"."account_id" = "accounts"."id"/,
  );
});

it("searches literally and never selects token hashes for staff", async () => {
  when('from "accounts"', [...live, null]);
  when('from "portal_memberships"', [accountId, "lee@example.org"]);
  expect(await listPortalAccounts("50%_a\\b")).toMatchObject({
    truncated: false,
    accounts: [{ accountId, members: ["lee@example.org"], invited: [] }],
  });
  expect(query.mock.calls[0][1]).toContain("%50\\%\\_a\\\\b%");
  when('from "accounts"', [...live, null, false, false]);
  await loadPortalAccount(accountId);
  expect(JSON.stringify(query.mock.calls)).not.toContain("token_hash");
});

it("lists unaccepted invitations by state, without token hashes or replaced links", async () => {
  const row = (email: string, expiresAt: string, canceledAt: string | null, ...account: unknown[]) =>
    [...live, inviteId, email, now, expiresAt, canceledAt, ...account];
  when(
    FIND,
    row("ana@example.org", future, null, now, false, false),
    row("ben@example.org", now, null, null, false, false),
    row("cam@example.org", future, now, now, false, true),
  );
  const { truncated, invitations } = await listPortalInvitations("50%");
  expect(truncated).toBe(false);
  expect(invitations.map(({ email, status, accountStatus }) => [email, status, accountStatus])).toEqual([
    ["ana@example.org", "pending", "suspended"],
    ["ben@example.org", "expired", null],
    ["cam@example.org", "canceled", "archived"],
  ]);
  const [text, params] = query.mock.calls[0];
  expect(text).toContain('"portal_invitations"."accepted_at" is null');
  expect(text).toMatch(/"portal_invitations"\."canceled_at" is null or not exists \(select .*"portal_invitations" "other_invitation"/);
  expect(text).toContain('"other_invitation"."account_id" = "portal_invitations"."account_id"');
  expect(text).not.toContain("token_hash");
  expect(params.filter((value: unknown) => value === "%50\\%%")).toHaveLength(2);
  expect(JSON.stringify(invitations)).not.toContain("token");
});
