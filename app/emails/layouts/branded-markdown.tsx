import React from "react";
import type { EmailLayoutDefinition } from "../layout-definition";
import { renderEmailMarkdownToHtml } from "../markdown-email";

export type BrandedMarkdownBodyCopy = {
  body: string;
};

export type BrandedMarkdownEmailProps = {
  logoUrl: string;
  /** Displayed logo width in CSS pixels. The height follows the image. */
  logoWidth?: number;
  copy: BrandedMarkdownBodyCopy;
};

const bodyMarkdownSlotHelp =
  "Supports headings, bold, italic, lists, and links. A single line break in the editor becomes a new line in the email.";

export const brandedMarkdownLayoutDefinition = {
  slots: [
    {
      id: "body",
      type: "markdown",
      required: false,
      emptyBehavior: "renderEmpty",
      adminLabel: "Body",
      adminHelpText: bodyMarkdownSlotHelp,
      placeholder: "Write your message…",
      defaultValue:
        "Hi {{customerName}},\n\n{{default_signature}}",
      allowPerSendEdit: true,
    },
  ],
} as const satisfies EmailLayoutDefinition;

const bodyTextStyle = {
  fontSize: "16px",
  lineHeight: "1.65",
  color: "#333333",
  // Long emails and URLs must break on narrow screens. word-wrap comes first as
  // the fallback for clients that do not support overflow-wrap: anywhere.
  wordWrap: "break-word",
  overflowWrap: "anywhere",
} as const;

export const BrandedMarkdownEmail: React.FC<BrandedMarkdownEmailProps> = ({
  logoUrl,
  logoWidth = 100,
  copy,
}) => {
  const bodyHtml = renderEmailMarkdownToHtml(copy.body);
  return (
    <div
      style={{
        margin: 0,
        // No width: 100% here. It would add the padding on top and overflow.
        padding: "32px 16px",
        backgroundColor: "#f7f7f5",
        fontFamily:
          "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
        color: "#262626",
      }}
    >
      <div
        style={{
          boxSizing: "border-box",
          width: "100%",
          maxWidth: "720px",
          margin: "0 auto",
          padding: "36px 32px",
          backgroundColor: "#ffffff",
          border: "1px solid #ecebe7",
          borderRadius: "16px",
          boxShadow: "0 10px 30px rgba(17, 24, 39, 0.06)",
        }}
      >
        <div style={{ textAlign: "left", marginBottom: "32px" }}>
          <img
            src={logoUrl}
            alt="Subtract Manufacturing"
            width={logoWidth}
            style={{
              display: "inline-block",
              width: `${logoWidth}px`,
              maxWidth: "100%",
              height: "auto",
              border: 0,
              outline: "none",
              textDecoration: "none",
            }}
          />
        </div>

        <div
          data-slot-id="body"
          style={bodyTextStyle}
          dangerouslySetInnerHTML={{
            __html: copy.body.trim().length > 0 ? bodyHtml : "",
          }}
        />
      </div>
    </div>
  );
};
