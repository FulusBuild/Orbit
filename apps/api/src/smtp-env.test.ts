import assert from "node:assert/strict";
import test from "node:test";
import { getSmtpConfig, smtpEnvironmentSchema } from "./smtp-env.js";

const completeSmtp = {
  SMTP_HOST: "smtp.example.test",
  SMTP_PORT: "587",
  SMTP_SECURE: "false",
  SMTP_USER: "orbit-test",
  SMTP_PASSWORD: "test-only-password",
  SMTP_FROM: "ORBIT <no-reply@example.test>",
};

test("development can start without SMTP configuration", () => {
  const result = smtpEnvironmentSchema.safeParse({ NODE_ENV: "development" });
  assert.equal(result.success, true);
  if (result.success) assert.equal(getSmtpConfig(result.data), null);
});

test("development accepts a complete SMTP configuration", () => {
  const result = smtpEnvironmentSchema.safeParse({
    NODE_ENV: "development",
    ...completeSmtp,
  });
  assert.equal(result.success, true);
  if (result.success) {
    assert.deepEqual(getSmtpConfig(result.data), {
      host: "smtp.example.test",
      port: 587,
      secure: false,
      user: "orbit-test",
      password: "test-only-password",
      from: "ORBIT <no-reply@example.test>",
    });
  }
});

test("production rejects missing SMTP configuration", () => {
  const result = smtpEnvironmentSchema.safeParse({ NODE_ENV: "production" });
  assert.equal(result.success, false);
  if (!result.success) {
    const missing = result.error.issues.map((issue) => issue.path[0]);
    for (const field of ["SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM"]) {
      assert.ok(missing.includes(field), `expected ${field} to be required`);
    }
  }
});

test("production accepts complete SMTP configuration", () => {
  const result = smtpEnvironmentSchema.safeParse({
    NODE_ENV: "production",
    ...completeSmtp,
  });
  assert.equal(result.success, true);
  if (result.success) assert.notEqual(getSmtpConfig(result.data), null);
});

test("partial SMTP configuration is rejected in every environment", () => {
  const result = smtpEnvironmentSchema.safeParse({
    NODE_ENV: "development",
    SMTP_HOST: "smtp.example.test",
  });
  assert.equal(result.success, false);
  if (!result.success) {
    assert.ok(result.error.issues.some((issue) => issue.path[0] === "SMTP_USER"));
    assert.ok(result.error.issues.some((issue) => issue.path[0] === "SMTP_PASSWORD"));
    assert.ok(result.error.issues.some((issue) => issue.path[0] === "SMTP_FROM"));
  }
});
