// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { InputField, PhoneInputField, SelectField, TextareaField } from "./FormField";

const fields = [
  ["InputField", (props: object) => <InputField label="City" {...props} />],
  ["TextareaField", (props: object) => <TextareaField label="City" {...props} />],
  ["SelectField", (props: object) => <SelectField label="City" {...props}><option>Muncie</option></SelectField>],
  ["PhoneInputField", (props: object) => <PhoneInputField label="City" {...props} />],
] as const;

describe("form fields", () => {
  it.each(fields)("%s shows its caption and error", (_name, field) => {
    render(field({ error: "Unknown city", required: true }));
    expect(screen.getByText("City")).toHaveTextContent("City *");
    expect(screen.getByText("Unknown city")).toBeVisible();
  });

  it.fails.each(fields)("BUG: the caption of %s is not its accessible name", (_name, field) => {
    render(field({}));
    expect(screen.getByLabelText("City")).toBeInTheDocument();
  });

  it.fails.each(fields)("BUG: a required %s does not tell the browser or a screen reader", (_name, field) => {
    render(field({ required: true }));
    expect(screen.getByText("City").parentElement!.querySelector("input, textarea, select")).toBeRequired();
  });

  it("formats a phone number while it is typed", async () => {
    render(<PhoneInputField label="Phone" name="phone" defaultValue="3172244251" />);
    const phone = screen.getByRole("textbox");
    expect(phone).toHaveValue("+1 (317) 224-4251");
    await userEvent.clear(phone);
    await userEvent.type(phone, "5550100123");
    expect(phone).toHaveValue("+1 (555) 010-0123");
  });
});
