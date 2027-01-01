import assert from "node:assert/strict";
import test from "node:test";
import { isTrustedOrigin } from "./origin.js";

const trusted = "https://orbit.example.com";

test("accepts the exact configured origin", () => {
  assert.equal(isTrustedOrigin(trusted, trusted), true);
});

test("normalizes a configured URL path to its origin", () => {
  assert.equal(isTrustedOrigin("https://orbit.example.com", "https://orbit.example.com/app"), true);
});

test("rejects a different scheme, host, port or subdomain", () => {
  assert.equal(isTrustedOrigin("http://orbit.example.com", trusted), false);
  assert.equal(isTrustedOrigin("https://www.orbit.example.com", trusted), false);
  assert.equal(isTrustedOrigin("https://attacker.example", trusted), false);
  assert.equal(isTrustedOrigin("https://orbit.example.com:8443", trusted), false);
});

test("rejects missing, null and malformed origins", () => {
  assert.equal(isTrustedOrigin(undefined, trusted), false);
  assert.equal(isTrustedOrigin("", trusted), false);
  assert.equal(isTrustedOrigin("null", trusted), false);
  assert.equal(isTrustedOrigin("not a URL", trusted), false);
});

test("does not accept attacker-controlled userinfo or lookalike hosts", () => {
  assert.equal(isTrustedOrigin("https://orbit.example.com@attacker.example", trusted), false);
  assert.equal(isTrustedOrigin("https://orbit.example.com.attacker.example", trusted), false);
});
