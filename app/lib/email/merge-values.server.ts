import sanitizeHtml from "sanitize-html";

import { escapeHtmlEntities } from "~/lib/email/simple-markdown-plain-html.server";

/**
 * Merge values (names, part files, addresses, ...) are often typed by strangers on
 * the website form, so they are plain text and must never act as markup. Escaping
 * them inside markdown is not reliable: the same escape shows up literally in a code
 * span or a URL. Instead the template is rendered with a marker in place of each
 * value, and the value goes in afterwards, escaped for HTML or for plain text.
 *
 * Markers are letters and digits only, so markdown, URL encoding and html-to-text
 * leave them alone. html-to-text upper-cases headings, hence the case handling.
 */
const MARKER = /zqmerge(\d+)zq/gi;

const ZERO_WIDTH_SPACE = "\u200b";
const EMAIL_WORD = /^[<(]?[\w.+'-]+@[\w.-]+[>).,;:!?]*$/;
const HTML_TAG = /<[/!]?[a-z][^>]*>/i;

/** Drops HTML tags, and the contents of script and style, from a value that has any. */
function stripMarkup(value: string): string {
  if (!HTML_TAG.test(value)) return value;
  return sanitizeHtml(value, { allowedTags: [], allowedAttributes: {} })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/**
 * Mail programs turn anything that looks like a web address into a link. A
 * zero-width space after "://" and before the next part of a domain prevents that
 * and cannot be seen. Email addresses stay intact so they can be copied.
 */
function preventAutoLink(value: string): string {
  return value.replace(/\S+/g, (word) =>
    EMAIL_WORD.test(word)
      ? word
      : word
          .replace(/:\/\//g, `:${ZERO_WIDTH_SPACE}//`)
          .replace(/(?<=[\p{L}\p{N}-])\.(?=\p{L}{2})/gu, `.${ZERO_WIDTH_SPACE}`),
  );
}

export function markMergeValues(values: Record<string, string>) {
  const entries = Object.entries(values);
  const plain = entries.map(([, value]) => preventAutoLink(stripMarkup(value)));

  const fill = (rendered: string, toOutput: (value: string) => string) =>
    rendered.replace(MARKER, (marker, index: string) => {
      const value = plain[Number(index)];
      if (value === undefined) return marker;
      return toOutput(marker.startsWith("Z") ? value.toUpperCase() : value);
    });

  return {
    /** Token key → marker, to interpolate into the template before rendering. */
    markers: Object.fromEntries(
      entries.map(([key, value], index) => [
        key,
        value === "" ? "" : `zqmerge${index}zq`,
      ]),
    ) as Record<string, string>,
    fillHtml: (html: string) =>
      fill(html, (value) =>
        escapeHtmlEntities(value).replace(/\r\n|\r|\n/g, "<br>"),
      ),
    fillText: (text: string) => fill(text, (value) => value),
  };
}

/**
 * Snippets are staff-authored template text and may contain tokens themselves, so
 * they become part of the template before any value goes in. Two rounds: a snippet
 * may use another snippet.
 */
export function expandSnippets(
  template: string,
  snippets: Record<string, string>,
): string {
  const once = (text: string) =>
    text.replace(/\{\{(\w+)\}\}/g, (token, key: string) =>
      Object.hasOwn(snippets, key) ? snippets[key] : token,
    );
  return once(once(template));
}

/** A header is one line, whatever the values in it contain. */
export function toSubjectLine(subject: string): string {
  // eslint-disable-next-line no-control-regex
  return subject.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();
}
