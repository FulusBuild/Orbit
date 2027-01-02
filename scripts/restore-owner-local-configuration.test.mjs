import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  resolveOwnerLocalRestoreConfig,
  verifyOwnerLedgerReaderPermissions,
  verifyOwnerRestoreStorageDirectory,
} from "./restore-owner-local-configuration.mjs";

const repositoryRoot = "/srv/orbit";
const restoreDirectory = "/srv/orbit-restore/storage";
const baseEnv = {
  ORBIT_RESTORE_TARGET: "staging",
  ORBIT_RESTORE_FENCED: "true",
  ORBIT_STORAGE_DRIVER: "local",
  ORBIT_STORAGE_DIR: ".orbit-storage",
  ORBIT_RESTORE_STORAGE_DIR: restoreDirectory,
  ORBIT_RESTORE_EXPECTED_STORAGE_DIR: restoreDirectory,
  ORBIT_RESTORE_WORKER_DATABASE_URL: "postgresql://restore_worker:secret@127.0.0.1:5432/orbit_staging",
  ORBIT_RESTORE_QUEUE_DATABASE_URL: "postgresql://restore_queue:secret@127.0.0.1:5432/orbit_staging",
  ORBIT_RESTORE_LEDGER_DATABASE_URL: "postgresql://restore_ledger:secret@127.0.0.1:5432/orbit_ledger_staging",
  ORBIT_RESTORE_EXPECTED_WORKER_DATABASE: "orbit_staging",
  ORBIT_RESTORE_EXPECTED_WORKER_ROLE: "orbit_restore_worker",
  ORBIT_RESTORE_EXPECTED_WORKER_CLUSTER_NAME: "orbit-staging-owner",
  ORBIT_RESTORE_EXPECTED_QUEUE_DATABASE: "orbit_staging",
  ORBIT_RESTORE_EXPECTED_QUEUE_ROLE: "orbit_restore_queue",
  ORBIT_RESTORE_EXPECTED_QUEUE_CLUSTER_NAME: "orbit-staging-owner",
  ORBIT_RESTORE_EXPECTED_LEDGER_DATABASE: "orbit_ledger_staging",
  ORBIT_RESTORE_EXPECTED_LEDGER_ROLE: "orbit_restore_ledger",
  ORBIT_RESTORE_EXPECTED_LEDGER_CLUSTER_NAME: "orbit-staging-ledger",
  ORBIT_RESTORE_MANIFEST_PATH: "/srv/orbit-restore/manifest.json",
  ORBIT_RESTORE_BACKUP_ID: "owner-backup-2027-01-02",
  ORBIT_DELETION_LEDGER_HMAC_KEY: Buffer.alloc(32, 7).toString("base64"),
};

test("accepts separate staging app, queue and owner-ledger databases with a distinct restore volume", () => {
  const config = resolveOwnerLocalRestoreConfig(baseEnv, repositoryRoot);
  assert.equal(config.storageDirectory, resolve(restoreDirectory));
  assert.equal(config.ledgerIdentity.role, "orbit_restore_ledger");
  assert.equal(config.ledgerHmacKey, baseEnv.ORBIT_DELETION_LEDGER_HMAC_KEY);
});

test("refuses a missing operator fence or non-staging restore target", () => {
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_RESTORE_FENCED: "false",
  }, repositoryRoot), { message: "RESTORE_REFUSED_UNLESS_STAGING_OPERATOR_FENCE_ATTESTED" });
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_RESTORE_TARGET: "production",
  }, repositoryRoot), { message: "RESTORE_REFUSED_UNLESS_STAGING_OPERATOR_FENCE_ATTESTED" });
});

test("refuses S3 profile settings and a restore path that aliases live storage", () => {
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_STORAGE_DRIVER: "s3",
  }, repositoryRoot), { message: "OWNER_RESTORE_REQUIRES_LOCAL_STORAGE_PROFILE" });
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_RESTORE_STORAGE_DIR: "/srv/orbit/live",
    ORBIT_RESTORE_EXPECTED_STORAGE_DIR: "/srv/orbit/live",
    ORBIT_STORAGE_DIR: "/srv/orbit/live",
  }, "/srv/orbit"), { message: "OWNER_RESTORE_STORAGE_DIRECTORY_MUST_NOT_BE_LIVE" });
});

test("rejects malformed database URL paths", () => {
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_RESTORE_LEDGER_DATABASE_URL: "postgresql://restore_ledger:secret@127.0.0.1:5432/%ZZ",
  }, repositoryRoot), { message: "OWNER_RESTORE_DATABASE_URL_INVALID_LEDGER" });
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_RESTORE_LEDGER_DATABASE_URL: "postgresql://restore_ledger:secret@127.0.0.1:5432/",
  }, repositoryRoot), { message: "OWNER_RESTORE_DATABASE_URL_INVALID_LEDGER" });
});

test("refuses ledger database reuse and role reuse", () => {
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_RESTORE_LEDGER_DATABASE_URL: baseEnv.ORBIT_RESTORE_WORKER_DATABASE_URL,
  }, repositoryRoot), { message: "OWNER_RESTORE_LEDGER_DATABASE_MUST_BE_SEPARATE" });
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_RESTORE_EXPECTED_LEDGER_ROLE: "orbit_restore_worker",
  }, repositoryRoot), { message: "OWNER_RESTORE_DATABASE_ROLES_MUST_BE_DISTINCT" });
});

test("requires absolute matching storage/manifest paths and canonical integrity key", () => {
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_RESTORE_STORAGE_DIR: "relative-restore",
    ORBIT_RESTORE_EXPECTED_STORAGE_DIR: "relative-restore",
  }, repositoryRoot), { message: "OWNER_RESTORE_STORAGE_DIRECTORY_IDENTITY_MISMATCH" });
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_RESTORE_MANIFEST_PATH: "manifest.json",
  }, repositoryRoot), { message: "OWNER_RESTORE_MANIFEST_PATH_MUST_BE_ABSOLUTE" });
  assert.throws(() => resolveOwnerLocalRestoreConfig({
    ...baseEnv,
    ORBIT_DELETION_LEDGER_HMAC_KEY: "not-a-key",
  }, repositoryRoot), { message: "OWNER_RESTORE_LEDGER_INTEGRITY_KEY_INVALID" });
});

test("requires a private, non-symlink restore storage directory", async () => {
  const parent = await mkdtemp(join(tmpdir(), "orbit-owner-restore-root-"));
  const directory = join(parent, "storage");
  const link = join(parent, "storage-link");
  try {
    await mkdir(directory, { mode: 0o700 });
    await verifyOwnerRestoreStorageDirectory(directory);
    await symlink(directory, link, "dir");
    await assert.rejects(verifyOwnerRestoreStorageDirectory(link), {
      message: "OWNER_RESTORE_STORAGE_DIRECTORY_UNSAFE",
    });
    await chmod(directory, 0o500);
    await assert.rejects(verifyOwnerRestoreStorageDirectory(directory), {
      message: "OWNER_RESTORE_STORAGE_DIRECTORY_UNSAFE",
    });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("requires read-only deletion ledger permissions", async () => {
  const allowed = {
    is_superuser: false,
    can_create_database: false,
    can_create_roles: false,
    bypasses_rls: false,
    can_use_reader_role: true,
    member_of_writer_role: false,
    can_use_writer_role: false,
    can_create_database_objects: false,
    can_use_schema: true,
    can_create_schema_objects: false,
    can_read_head: true,
    can_insert_head: false,
    can_update_head: false,
    can_delete_head: false,
    can_truncate_head: false,
    can_read_events: true,
    can_insert_events: false,
    can_update_events: false,
    can_delete_events: false,
    can_truncate_events: false,
  };
  await verifyOwnerLedgerReaderPermissions({
    async query(sql) {
      assert.match(sql, /has_table_privilege/u);
      return { rows: [allowed] };
    },
  });
  for (const forbidden of [
    "is_superuser",
    "can_create_database",
    "can_create_roles",
    "bypasses_rls",
    "member_of_writer_role",
    "can_use_writer_role",
    "can_create_database_objects",
    "can_create_schema_objects",
    "can_insert_head",
    "can_update_head",
    "can_delete_head",
    "can_truncate_head",
    "can_insert_events",
    "can_update_events",
    "can_delete_events",
    "can_truncate_events",
  ]) {
    await assert.rejects(verifyOwnerLedgerReaderPermissions({
      async query() {
        return { rows: [{ ...allowed, [forbidden]: true }] };
      },
    }), { message: "OWNER_RESTORE_LEDGER_READER_PRIVILEGES_INVALID" });
  }
});
