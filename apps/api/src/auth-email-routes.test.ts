import assert from "node:assert/strict";
import test from "node:test";
import { isAuthEmailDeliveryAction } from "./auth-email-routes.js";

test("identifies authentication actions that require email delivery", () => {
  for (const path of [
    "/api/auth/sign-up/email",
    "/api/auth/send-verification-email",
    "/api/auth/request-password-reset",
    "/api/auth/change-email",
  ]) {
    assert.equal(isAuthEmailDeliveryAction(path), true, path);
  }
});

test("does not block sign-in, session or unrelated authentication routes", () => {
  for (const path of [
    "/api/auth/sign-in/email",
    "/api/auth/get-session",
    "/api/auth/sign-out",
    "/v1/me",
  ]) {
    assert.equal(isAuthEmailDeliveryAction(path), false, path);
  }
});

test("supports a configured auth base path and trailing slash", () => {
  assert.equal(
    isAuthEmailDeliveryAction("/custom/api/auth/request-password-reset/"),
    true,
  );
});


test("owner-operated mode exempts only the token-gated first signup from SMTP", () => {
  assert.equal(
    isAuthEmailDeliveryAction("/api/auth/sign-up/email", { allowOwnerBootstrapSignup: true }),
    false,
  );
  for (const path of [
    "/api/auth/send-verification-email",
    "/api/auth/request-password-reset",
    "/api/auth/change-email",
  ]) {
    assert.equal(
      isAuthEmailDeliveryAction(path, { allowOwnerBootstrapSignup: true }),
      true,
      path,
    );
  }
});
