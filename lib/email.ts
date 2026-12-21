import { Resend } from "resend";
import { CONTACT_EMAIL, RESTAURANT_NAME } from "./config";
import { ContactFormInput } from "./validation";

const resendApiKey = process.env.RESEND_API_KEY;
const resendContactFromEmail =
  process.env.RESEND_FROM_EMAIL ||
  (process.env.RESEND_DOMAIN
    ? `contact@${process.env.RESEND_DOMAIN}`
    : "onboarding@resend.dev");

const resend = resendApiKey ? new Resend(resendApiKey) : null;

// Strip CR/LF so user-supplied strings can't break out of a header line
// (e.g. inject a fake `Subject:` or extra `To:` via Resend) and collapse
// whitespace. Use on anything that ends up in a single-line context.
function sanitizeOneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

// Normalize line endings for multi-line body fields. We keep newlines, but
// never raw CR which can confuse downstream parsers.
function sanitizeMultiLine(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

// Sends a copy of the contact form to the restaurant.
// (The per-order owner notification email was removed 2026-08-20 — the
// dashboard + ring is the alert path, and Resend credits are reserved for
// promo campaigns. See docs/PROMO_PLAN-2026-08-18.md, Lane C.)
export async function sendContactEmail(input: ContactFormInput) {
  if (!resend) {
    console.warn(
      "[email] RESEND_API_KEY is not set. Contact emails will not be sent.",
    );
    return;
  }

  if (!CONTACT_EMAIL) {
    console.warn(
      "[email] RESTAURANT_CONTACT_EMAIL not set — skipping contact email",
    );
    return;
  }

  const safeName = sanitizeOneLine(input.name);
  const body = [
    `New contact form submission for ${RESTAURANT_NAME}`,
    ``,
    `Name: ${safeName}`,
    `Email: ${sanitizeOneLine(input.email)}`,
    ``,
    `Message:`,
    sanitizeMultiLine(input.message),
  ].join("\n");

  const { error } = await resend.emails.send({
    from: `${RESTAURANT_NAME} Website <${resendContactFromEmail}>`,
    to: CONTACT_EMAIL,
    subject: `New contact form message from ${safeName}`,
    text: body,
  });
  if (error) {
    console.error("[email] contact email failed:", error);
  }
}
