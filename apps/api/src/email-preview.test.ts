import assert from "node:assert/strict";
import test from "node:test";
import { formatLocalAuthEmail } from "./email-preview.js";

test("local auth email preview prints a usable link without sending mail", () => {
  const output = formatLocalAuthEmail({
    to: "local@example.test",
    subject: "Verify your ORBIT account",
    text: "Open this link: http://localhost:3000/verify?token=local-test-token",
  });

  assert.match(output, /ORBIT LOCAL EMAIL \(NOT SENT\)/u);
  assert.match(output, /local@example\.test/u);
  assert.match(output, /http:\/\/localhost:3000\/verify\?token=local-test-token/u);
  assert.match(output, /END ORBIT LOCAL EMAIL/u);
});

test("local auth email preview keeps headers on one line", () => {
  const output = formatLocalAuthEmail({
    to: "local@example.test\r\nBcc: attacker@example.test",
    subject: "Reset\nInjected header",
    text: "http://localhost:3000/reset-password?token=test",
  });

  assert.match(output, /To: local@example\.test Bcc: attacker@example\.test/u);
  assert.match(output, /Subject: Reset Injected header/u);
  assert.match(output, /http:\/\/localhost:3000\/reset-password\?token=test/u);
});
