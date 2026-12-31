import assert from "node:assert/strict";
import test from "node:test";
import { resolveRestoreS3Mode } from "./restore-s3-configuration.mjs";

const endpoints = {
  dataEndpoint: "http://127.0.0.1:8333",
  ledgerEndpoint: "http://127.0.0.1:8334",
  workerDatabaseUrl: "postgresql://restore:secret@127.0.0.1:5432/orbit_restore",
  queueDatabaseUrl: "postgresql://restore:secret@localhost:5432/orbit_restore",
};

test("keeps production AWS mode as the default", () => {
  assert.deepEqual(resolveRestoreS3Mode({
    allowLocalS3: false,
    nodeEnv: "production",
    dataEndpoint: endpoints.dataEndpoint,
    ledgerEndpoint: endpoints.ledgerEndpoint,
    workerDatabaseUrl: endpoints.workerDatabaseUrl,
    queueDatabaseUrl: endpoints.queueDatabaseUrl,
  }), { localTestMode: false });
});

test("allows local mode only with two distinct loopback HTTP endpoints", () => {
  assert.deepEqual(resolveRestoreS3Mode({
    allowLocalS3: true,
    nodeEnv: "test",
    ...endpoints,
  }), { localTestMode: true });
});

test("rejects loopback endpoints on the same port even when host spellings differ", () => {
  assert.throws(() => resolveRestoreS3Mode({
    allowLocalS3: true,
    nodeEnv: "test",
    dataEndpoint: "http://localhost:8333",
    ledgerEndpoint: "http://127.0.0.1:8333",
    workerDatabaseUrl: endpoints.workerDatabaseUrl,
    queueDatabaseUrl: endpoints.queueDatabaseUrl,
  }), { message: "RESTORE_LOCAL_S3_ENDPOINTS_MUST_BE_DISTINCT" });
});

test("rejects remote PostgreSQL targets in local S3 mode", () => {
  assert.throws(() => resolveRestoreS3Mode({
    allowLocalS3: true,
    nodeEnv: "test",
    ...endpoints,
    workerDatabaseUrl: "postgresql://restore:secret@db.example.com/orbit_restore",
  }), { message: "RESTORE_LOCAL_S3_REQUIRES_LOOPBACK_DATABASES" });
});

test("rejects local S3 mode in production", () => {
  assert.throws(() => resolveRestoreS3Mode({
    allowLocalS3: true,
    nodeEnv: "production",
    ...endpoints,
  }), { message: "RESTORE_LOCAL_S3_FORBIDDEN_IN_PRODUCTION" });
});

test("rejects a shared data and ledger endpoint", () => {
  assert.throws(() => resolveRestoreS3Mode({
    allowLocalS3: true,
    nodeEnv: "test",
    dataEndpoint: endpoints.dataEndpoint,
    ledgerEndpoint: endpoints.dataEndpoint,
    workerDatabaseUrl: endpoints.workerDatabaseUrl,
    queueDatabaseUrl: endpoints.queueDatabaseUrl,
  }), { message: "RESTORE_LOCAL_S3_ENDPOINTS_MUST_BE_DISTINCT" });
});

test("rejects non-loopback HTTP hosts", () => {
  assert.throws(() => resolveRestoreS3Mode({
    allowLocalS3: true,
    nodeEnv: "test",
    dataEndpoint: "http://192.168.1.20:8333",
    ledgerEndpoint: endpoints.ledgerEndpoint,
    workerDatabaseUrl: endpoints.workerDatabaseUrl,
    queueDatabaseUrl: endpoints.queueDatabaseUrl,
  }), { message: "RESTORE_LOCAL_S3_REQUIRES_LOOPBACK_HTTP_ENDPOINTS" });
});

test("rejects credentials, paths and query strings in local endpoints", () => {
  for (const dataEndpoint of [
    "http://user:pass@127.0.0.1:8333",
    "http://127.0.0.1:8333/proxy",
    "http://127.0.0.1:8333/?unsafe=1",
  ]) {
    assert.throws(() => resolveRestoreS3Mode({
      allowLocalS3: true,
      nodeEnv: "test",
      dataEndpoint,
      ledgerEndpoint: endpoints.ledgerEndpoint,
      workerDatabaseUrl: endpoints.workerDatabaseUrl,
      queueDatabaseUrl: endpoints.queueDatabaseUrl,
    }), { message: "RESTORE_LOCAL_S3_REQUIRES_LOOPBACK_HTTP_ENDPOINTS" });
  }
});
