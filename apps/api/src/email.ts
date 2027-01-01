import nodemailer from "nodemailer";
import { env } from "./env.js";
import { formatLocalAuthEmail } from "./email-preview.js";

const transporter = env.AUTH_EMAIL_MODE === "smtp"
  ? nodemailer.createTransport({
      host: env.SMTP_HOST!,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: {
        user: env.SMTP_USER!,
        pass: env.SMTP_PASSWORD!,
      },
    })
  : null;

export async function sendAuthEmail(input: {
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<void> {
  if (!transporter) {
    // Local-only mode: print the verification/reset link to the API terminal.
    // Environment validation prevents this transport from running in production.
    process.stdout.write(formatLocalAuthEmail(input));
    return;
  }

  await transporter.sendMail({
    from: env.SMTP_FROM!,
    to: input.to,
    subject: input.subject,
    text: input.text,
    html: input.html,
  });
}
