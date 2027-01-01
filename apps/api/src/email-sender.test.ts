import assert from "node:assert/strict";
import test from "node:test";
import {
  AuthEmailDeliveryError,
  AuthEmailUnavailableError,
  createAuthEmailSender,
  type AuthEmailInput,
} from "./email-sender.js";
import type { SmtpConfig } from "./smtp-env.js";

const message: AuthEmailInput = {
  to: "person@example.test",
  subject: "Verify your ORBIT email",
  text: "Verification link",
  html: "<p>Verification link</p>",
};

const config: SmtpConfig = {
  host: "smtp.example.test",
  port: 587,
  secure: false,
  user: "orbit-test",
  password: "test-only-password",
  from: "ORBIT <no-reply@example.test>",
};

test("email sending fails explicitly and does not create a transport when SMTP is unavailable", async () => {
  let transportCreated = false;
  const send = createAuthEmailSender(null, () => {
    transportCreated = true;
    return { sendMail: async () => undefined };
  });

  await assert.rejects(send(message), (error: unknown) =>
    error instanceof AuthEmailUnavailableError &&
    error.code === "AUTH_EMAIL_UNAVAILABLE",
  );
  assert.equal(transportCreated, false);
});

test("configured email sender passes the message and sender identity to the transport", async () => {
  let receivedConfig: SmtpConfig | undefined;
  let receivedMessage: unknown;
  const send = createAuthEmailSender(config, (smtpConfig) => {
    receivedConfig = smtpConfig;
    return {
      sendMail: async (mail) => {
        receivedMessage = mail;
      },
    };
  });

  await send(message);

  assert.deepEqual(receivedConfig, config);
  assert.deepEqual(receivedMessage, {
    from: config.from,
    ...message,
  });
});

test("SMTP relay errors are converted to a safe delivery error", async () => {
  const send = createAuthEmailSender(config, () => ({
    sendMail: async () => {
      throw new Error("private relay hostname and credential details");
    },
  }));

  await assert.rejects(send(message), (error: unknown) =>
    error instanceof AuthEmailDeliveryError &&
    error.code === "AUTH_EMAIL_DELIVERY_FAILED" &&
    !error.message.includes("private relay"),
  );
});
