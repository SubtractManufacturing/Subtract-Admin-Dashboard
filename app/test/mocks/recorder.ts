/** One outbound call the app made to a mocked service. */
export type RecordedCall = {
  service: "supabase" | "postmark" | "stripe" | "hibp" | "discord" | "conversion";
  operation: string;
  method: string;
  url: string;
  /** Parsed JSON, form fields, or raw text, depending on what was sent. */
  body: unknown;
};

export type Recorder = (call: RecordedCall) => void;

export async function readBody(request: Request): Promise<unknown> {
  const type = request.headers.get("content-type") ?? "";
  const copy = request.clone();
  if (type.includes("application/json")) return copy.json().catch(() => null);
  if (type.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(await copy.text()));
  }
  if (type.includes("multipart/form-data")) {
    const form = await copy.formData();
    return Object.fromEntries(
      [...form.entries()].map(([key, value]) => [
        key,
        typeof value === "string" ? value : { file: value.name, size: value.size },
      ]),
    );
  }
  return copy.text();
}
