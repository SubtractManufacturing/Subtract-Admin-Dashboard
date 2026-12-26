import type { SentEmail } from "../db/schema";
import { getEnv } from "../env.server";

const SERVER_TOKEN =
  getEnv("POSTMARK_SERVER_TOKEN") || getEnv("POSTMARK_API_TOKEN");
const MESSAGE_STREAM = getEnv("POSTMARK_MESSAGE_STREAM");

/** Avoid hanging indefinitely when outbound HTTPS to Postmark is blocked or stalled. */
const POSTMARK_REQUEST_TIMEOUT_MS = 60_000;

function isAbortOrTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" ||
      error.name === "TimeoutError" ||
      /aborted|timeout/i.test(error.message))
  );
}

/** Failures that only happen before a connection exists, so nothing left this machine. */
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

type NetworkError = { code?: string; syscall?: string; errors?: NetworkError[] };

/** ETIMEDOUT and EHOSTUNREACH can also hit an open connection; the syscall tells them apart. */
function isConnectFailure(error: NetworkError): boolean {
  return (
    error.syscall === "connect" ||
    (error.code != null && NOT_SENT_CODES.has(error.code))
  );
}

function certainlyNotSent(error: unknown): boolean {
  const cause = (error as { cause?: NetworkError } | null)?.cause;
  if (!cause) return false;
  // One entry per address that was tried.
  if (cause.errors?.length) return cause.errors.every(isConnectFailure);
  return isConnectFailure(cause);
}

/** Postmark may or may not have accepted the message; sending it again could reach the customer twice. */
function deliveryUnknown(error: Error): Error {
  return Object.assign(error, { deliveryUnknown: true });
}

if (!SERVER_TOKEN) {
  console.warn(
    "POSTMARK_SERVER_TOKEN or POSTMARK_API_TOKEN must be set to send emails"
  );
}

export interface PostmarkAttachment {
  Name: string;
  Content: string; // base64
  ContentType: string;
}

/** `permanent`: refused for good. `deliveryUnknown`: may have been accepted. Neither: safe to retry. */
export type PostmarkSendError = Error & {
  permanent?: boolean;
  deliveryUnknown?: boolean;
};

export type PostmarkTransactionalPayload = {
  fromEmail: string;
  fromDisplayName: string | null;
  toAddresses: string[];
  replyTo: string | null;
  subject: string;
  htmlBody: string;
  textBody: string;
  /** When set, replaces To. Intentionally omitted for admin template test sends. */
  recipientOverride?: string | null;
  ccAddresses?: string[] | null;
  /** Hidden copy; does not change the primary To recipient. */
  globalBcc?: string | null;
  attachments?: PostmarkAttachment[];
};

/**
 * Sends one message via Postmark. Prefer this for ad-hoc sends; queued mail uses
 * {@link sendViaPostmark} with a `sent_emails` row.
 *
 * Returns the MessageID, or null when Postmark accepted the message but its answer
 * could not be read. Failures are {@link PostmarkSendError}s.
 */
export async function sendPostmarkTransactionalEmail(
  input: PostmarkTransactionalPayload,
): Promise<string | null> {
  if (!SERVER_TOKEN) {
    throw new Error(
      "POSTMARK_SERVER_TOKEN or POSTMARK_API_TOKEN must be set to send emails",
    );
  }

  const from = input.fromDisplayName
    ? `${input.fromDisplayName} <${input.fromEmail}>`
    : input.fromEmail;

  const isOverride = !!input.recipientOverride;
  const to = isOverride
    ? input.recipientOverride!
    : input.toAddresses.join(", ");
  const cc =
    !isOverride && input.ccAddresses?.length
      ? input.ccAddresses.join(", ")
      : undefined;

  const bccRaw = (input.globalBcc ?? "").trim();
  const toLower = to.toLowerCase();
  const bccLower = bccRaw.toLowerCase();
  const duplicatesEnvelope =
    !bccRaw ||
    bccLower === toLower ||
    input.toAddresses.some((a) => a.toLowerCase() === bccLower) ||
    Boolean(
      input.ccAddresses?.some((a) => a.toLowerCase() === bccLower),
    );
  const bccFinal = duplicatesEnvelope ? undefined : bccRaw;

  const attachmentBuffers = input.attachments ?? [];

  const payload = {
    From: from,
    To: to,
    ...(cc ? { Cc: cc } : {}),
    ...(bccFinal ? { Bcc: bccFinal } : {}),
    ...(input.replyTo ? { ReplyTo: input.replyTo } : {}),
    ...(MESSAGE_STREAM ? { MessageStream: MESSAGE_STREAM } : {}),
    Subject: input.subject,
    HtmlBody: input.htmlBody,
    TextBody: input.textBody ?? "",
    Attachments: attachmentBuffers,
  };

  let response: Response;
  try {
    response = await fetch("https://api.postmarkapp.com/email", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Postmark-Server-Token": SERVER_TOKEN,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(POSTMARK_REQUEST_TIMEOUT_MS),
    });
  } catch (e: unknown) {
    if (isAbortOrTimeout(e)) {
      throw deliveryUnknown(
        new Error(
          `Postmark request timed out after ${POSTMARK_REQUEST_TIMEOUT_MS / 1000}s. Check network, VPN, or firewall access to api.postmarkapp.com.`,
        ),
      );
    }
    if (certainlyNotSent(e)) throw e;
    throw deliveryUnknown(e instanceof Error ? e : new Error(String(e)));
  }

  if (response.status === 429) {
    throw new Error("Postmark rate limit (429) — will retry");
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    const isPermanent = response.status >= 400 && response.status < 500;
    const err: PostmarkSendError = new Error(
      `Postmark error ${response.status}: ${body}`,
    );
    err.permanent = isPermanent;
    // Postmark documents 500 and 503 as "not accepted". Any other 5xx comes from a
    // gateway in front of it, which cannot tell us what Postmark did.
    if (response.status > 500 && response.status !== 503) throw deliveryUnknown(err);
    throw err;
  }

  const data = (await response.json().catch(() => null)) as {
    MessageID?: string;
  } | null;
  return data?.MessageID ?? null;
}

export async function sendViaPostmark(
  row: SentEmail,
  attachmentBuffers: PostmarkAttachment[],
  options?: { globalBcc?: string | null },
) {
  return sendPostmarkTransactionalEmail({
    fromEmail: row.fromEmail,
    fromDisplayName: row.fromDisplayName,
    toAddresses: row.toAddresses,
    replyTo: row.replyTo,
    subject: row.subject,
    htmlBody: row.htmlBody,
    textBody: row.textBody ?? "",
    recipientOverride: row.recipientOverride,
    ccAddresses: row.ccAddresses,
    globalBcc: options?.globalBcc ?? null,
    attachments: attachmentBuffers,
  });
}
