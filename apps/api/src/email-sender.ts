import nodemailer from "nodemailer";
import type { SmtpConfig } from "./smtp-env.js";

export type AuthEmailInput = {
  to: string;
  subject: string;
  text: string;
  html: string;
};

type OutgoingAuthEmail = AuthEmailInput & { from: string };
type AuthEmailTransport = {
  sendMail(message: OutgoingAuthEmail): Promise<void>;
};
type TransportFactory = (config: SmtpConfig) => AuthEmailTransport;

export class AuthEmailUnavailableError extends Error {
  readonly code = "AUTH_EMAIL_UNAVAILABLE";

  constructor() {
    super("ORBIT email delivery is unavailable because SMTP is not configured.");
    this.name = "AuthEmailUnavailableError";
  }
}

export class AuthEmailDeliveryError extends Error {
  readonly code = "AUTH_EMAIL_DELIVERY_FAILED";

  constructor() {
    super("ORBIT could not deliver the email through the configured SMTP relay.");
    this.name = "AuthEmailDeliveryError";
  }
}

function createSmtpTransport(config: SmtpConfig): AuthEmailTransport {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: {
      user: config.user,
      pass: config.password,
    },
  });

  return {
    async sendMail(message) {
      await transport.sendMail(message);
    },
  };
}

export function createAuthEmailSender(
  config: SmtpConfig | null,
  transportFactory: TransportFactory = createSmtpTransport,
): (input: AuthEmailInput) => Promise<void> {
  const transport = config ? transportFactory(config) : null;

  return async (input) => {
    if (!config || !transport) {
      throw new AuthEmailUnavailableError();
    }

    try {
      await transport.sendMail({
        from: config.from,
        to: input.to,
        subject: input.subject,
        text: input.text,
        html: input.html,
      });
    } catch {
      // Do not expose relay diagnostics, credentials, recipient data or message
      // contents through an authentication response.
      throw new AuthEmailDeliveryError();
    }
  };
}
