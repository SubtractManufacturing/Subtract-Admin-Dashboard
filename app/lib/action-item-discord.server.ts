import { eq } from "drizzle-orm";
import { activeActionItems } from "./action-item-feed.server";
import { db } from "./db";
import {
  ACTION_ITEM_SETTINGS,
  JOB_BOARD_SETTINGS,
  getDeveloperSetting,
  setDeveloperSetting,
} from "./developerSettings";
import { getEnv } from "./env.server";
import {
  parseDiscordWebhookId,
  validateJobBoardWebhookUrl,
} from "./job-board/webhook";

const setting = ACTION_ITEM_SETTINGS.DISCORD_WEBHOOK_URL;
type Result = { ok: boolean; message: string };

export async function actionItemDiscordConfigured() {
  return Boolean(await getDeveloperSetting(setting));
}

async function validate(raw: string) {
  const result = validateJobBoardWebhookUrl(raw);
  if (!result.ok || !result.url) return null;
  const url = new URL(result.url);
  if (
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !/^\/api\/webhooks\/\d+\/[\w.-]+\/?$/.test(url.pathname)
  )
    return null;
  // Recheck at delivery too, in case the vendor webhook changed later.
  const board = await getDeveloperSetting(JOB_BOARD_SETTINGS.WEBHOOK_URL);
  if (board && parseDiscordWebhookId(board) === parseDiscordWebhookId(url.href))
    return null;
  return url;
}

const invalid = {
  ok: false,
  message:
    "Enter a Discord webhook for a private staff channel, separate from the Job Board webhook.",
};

export async function saveActionItemDiscord(
  raw: string | null,
  actor: string,
): Promise<Result> {
  const url = raw === null ? null : await validate(raw);
  if (raw !== null && !url) return invalid;
  const saved = await setDeveloperSetting(setting, url?.href ?? null, actor);
  if (!saved) return { ok: false, message: "Could not save Discord settings." };
  return {
    ok: true,
    message: url
      ? "Discord notifications enabled."
      : "Discord notifications disabled.",
  };
}

function actionItemsLink(id?: string) {
  const base = getEnv("PUBLIC_APP_URL")?.trim();
  if (!base) return;
  try {
    const url = new URL("/ActionItems", base);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    if (id) url.hash = "item-" + id;
    return url.href;
  } catch {
    return;
  }
}

async function send(
  url: URL,
  title: string,
  description: string,
  id?: string,
): Promise<Result> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: title.slice(0, 256),
          description: description.slice(0, 512),
          url: actionItemsLink(id),
          color: 0xb62e35,
          footer: { text: "Subtract · Action Items" },
        },
      ],
    }),
  });
  return response.ok
    ? { ok: true, message: "Test notification sent." }
    : { ok: false, message: `Discord returned HTTP ${response.status}.` };
}

export async function testActionItemDiscord(): Promise<Result> {
  try {
    const url = await validate((await getDeveloperSetting(setting)) ?? "");
    if (!url) return invalid;
    return await send(
      url,
      "Action Items test",
      "New staff notifications will appear here.",
    );
  } catch {
    return {
      ok: false,
      message:
        "Could not reach Discord. Check the saved webhook and try again.",
    };
  }
}

async function deliver(id: string) {
  const raw = await getDeveloperSetting(setting);
  if (!raw) return;
  const url = await validate(raw);
  if (!url) throw new Error("Invalid staff webhook");
  const feed = activeActionItems();
  const [item] = await db.select().from(feed).where(eq(feed.id, id));
  if (!item) return;
  // RFQ titles can contain storage keys and review descriptions contain emails.
  const result = await (item.type === "rfq_import_failure"
    ? send(
        url,
        "RFQ import failed",
        "Review the failed import in Action Items.",
        id,
      )
    : send(
        url,
        item.title,
        item.type === "dibs_review"
          ? item.description
          : item.type === "vendor_report"
            ? "A shop needs a response. Review the message in Action Items."
            : "Multiple customers matched this quote. Review the match in Action Items.",
        id,
      ));
  if (!result.ok) console.error("[Action Items]", result.message);
}

// Called once after the creating transaction commits. Discord is best effort.
export async function notifyNewActionItem(id: string) {
  try {
    await deliver(id);
  } catch {
    console.error("[Action Items] Discord delivery failed for item", id);
  }
}
