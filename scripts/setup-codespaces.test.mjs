import test from "node:test";
import assert from "node:assert/strict";
import { resolveCodespacesOrigins } from "./setup-codespaces.mjs";

test("builds separate private web and API HTTPS origins for a Codespace", () => {
  assert.deepEqual(resolveCodespacesOrigins({
    CODESPACE_NAME: "friendly-orbit-abc123",
    GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: "app.github.dev",
  }), {
    apiBaseUrl: "https://friendly-orbit-abc123-4000.app.github.dev",
    webOrigin: "https://friendly-orbit-abc123-3000.app.github.dev",
    apiHost: "0.0.0.0",
  });
});

test("refuses to guess Codespaces origins when environment is incomplete", () => {
  assert.throws(() => resolveCodespacesOrigins({ CODESPACE_NAME: "orbit-123" }), /forwarding environment variables are missing/u);
  assert.throws(() => resolveCodespacesOrigins({ GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: "app.github.dev" }), /forwarding environment variables are missing/u);
});

test("rejects unexpected hostname input before writing environment files", () => {
  assert.throws(() => resolveCodespacesOrigins({
    CODESPACE_NAME: "orbit.example/path",
    GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: "app.github.dev",
  }), /unexpected Codespaces name/u);
  assert.throws(() => resolveCodespacesOrigins({
    CODESPACE_NAME: "orbit-123",
    GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: "attacker.example/path",
  }), /unexpected Codespaces forwarding domain/u);
});
