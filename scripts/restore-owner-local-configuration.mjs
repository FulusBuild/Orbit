import { isAbsolute, resolve } from "node:path";
import { lstat } from "node:fs/promises";

function required(env, name) {
  const value = env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("OWNER_RESTORE_CONFIG_MISSING_" + name);
  }
  return value;
}

function postgresTarget(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("OWNER_RESTORE_DATABASE_URL_INVALID_" + label);
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !url.hostname ||
      url.username.length === 0 ||
      url.password.length === 0 ||
      url.search ||
      url.hash) {
    throw new Error("OWNER_RESTORE_DATABASE_URL_INVALID_" + label);
  }
  let databasePath;
  try {
    databasePath = decodeURIComponent(url.pathname);
  } catch {
    throw new Error("OWNER_RESTORE_DATABASE_URL_INVALID_" + label);
  }
  if (!databasePath.startsWith("/") || databasePath.length < 2) {
    throw new Error("OWNER_RESTORE_DATABASE_URL_INVALID_" + label);
  }
  return [
    url.hostname.toLowerCase(),
    url.port || "5432",
    databasePath,
  ].join("|");
}

function identity(env, kind) {
  const label = kind.toUpperCase();
  return {
    database: required(env, "ORBIT_RESTORE_EXPECTED_" + label + "_DATABASE"),
    role: required(env, "ORBIT_RESTORE_EXPECTED_" + label + "_ROLE"),
    clusterName: required(env, "ORBIT_RESTORE_EXPECTED_" + label + "_CLUSTER_NAME"),
  };
}

function validateIntegrityKey(value) {
  const decoded = Buffer.from(value, "base64");
  if (
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(value) ||
    decoded.length < 32 ||
    decoded.toString("base64").replace(/=+$/u, "") !== value.replace(/=+$/u, "")
  ) {
    throw new Error("OWNER_RESTORE_LEDGER_INTEGRITY_KEY_INVALID");
  }
  return value;
}

export function resolveOwnerLocalRestoreConfig(env, repositoryRoot) {
  if (env.ORBIT_RESTORE_TARGET !== "staging" || env.ORBIT_RESTORE_FENCED !== "true") {
    throw new Error("RESTORE_REFUSED_UNLESS_STAGING_OPERATOR_FENCE_ATTESTED");
  }
  if (env.ORBIT_STORAGE_DRIVER !== "local") {
    throw new Error("OWNER_RESTORE_REQUIRES_LOCAL_STORAGE_PROFILE");
  }

  const storageDirectory = required(env, "ORBIT_RESTORE_STORAGE_DIR");
  const expectedStorageDirectory = required(env, "ORBIT_RESTORE_EXPECTED_STORAGE_DIR");
  if (!isAbsolute(storageDirectory) ||
      resolve(storageDirectory) !== resolve(expectedStorageDirectory)) {
    throw new Error("OWNER_RESTORE_STORAGE_DIRECTORY_IDENTITY_MISMATCH");
  }
  const liveStorageDirectory = resolve(repositoryRoot, env.ORBIT_STORAGE_DIR || ".orbit-storage");
  if (resolve(storageDirectory) === liveStorageDirectory) {
    throw new Error("OWNER_RESTORE_STORAGE_DIRECTORY_MUST_NOT_BE_LIVE");
  }

  const workerDatabaseUrl = required(env, "ORBIT_RESTORE_WORKER_DATABASE_URL");
  const queueDatabaseUrl = required(env, "ORBIT_RESTORE_QUEUE_DATABASE_URL");
  const ledgerDatabaseUrl = required(env, "ORBIT_RESTORE_LEDGER_DATABASE_URL");
  const workerTarget = postgresTarget(workerDatabaseUrl, "WORKER");
  const queueTarget = postgresTarget(queueDatabaseUrl, "QUEUE");
  const ledgerTarget = postgresTarget(ledgerDatabaseUrl, "LEDGER");
  if (ledgerTarget === workerTarget || ledgerTarget === queueTarget) {
    throw new Error("OWNER_RESTORE_LEDGER_DATABASE_MUST_BE_SEPARATE");
  }

  const workerIdentity = identity(env, "worker");
  const queueIdentity = identity(env, "queue");
  const ledgerIdentity = identity(env, "ledger");
  if (
    workerIdentity.role === queueIdentity.role ||
    ledgerIdentity.role === workerIdentity.role ||
    ledgerIdentity.role === queueIdentity.role
  ) {
    throw new Error("OWNER_RESTORE_DATABASE_ROLES_MUST_BE_DISTINCT");
  }
  const roles = [workerIdentity, queueIdentity, ledgerIdentity];
  for (const expected of roles) {
    if (!expected.role.startsWith("orbit_restore_") ||
        !expected.clusterName.startsWith("orbit-staging-")) {
      throw new Error("OWNER_RESTORE_EXPECTED_DATABASE_IDENTITY_INVALID");
    }
  }

  const manifestPath = required(env, "ORBIT_RESTORE_MANIFEST_PATH");
  if (!isAbsolute(manifestPath)) throw new Error("OWNER_RESTORE_MANIFEST_PATH_MUST_BE_ABSOLUTE");

  return {
    manifestPath,
    backupId: required(env, "ORBIT_RESTORE_BACKUP_ID"),
    storageDirectory: resolve(storageDirectory),
    workerDatabaseUrl,
    queueDatabaseUrl,
    ledgerDatabaseUrl,
    workerIdentity,
    queueIdentity,
    ledgerIdentity,
    ledgerHmacKey: validateIntegrityKey(required(env, "ORBIT_DELETION_LEDGER_HMAC_KEY")),
  };
}

export async function verifyOwnerRestoreStorageDirectory(path) {
  let metadata;
  try {
    metadata = await lstat(path);
  } catch {
    throw new Error("OWNER_RESTORE_STORAGE_DIRECTORY_UNAVAILABLE");
  }
  if (
    metadata.isSymbolicLink() ||
    !metadata.isDirectory() ||
    (metadata.mode & 0o700) !== 0o700 ||
    (metadata.mode & 0o077) !== 0
  ) {
    throw new Error("OWNER_RESTORE_STORAGE_DIRECTORY_UNSAFE");
  }
}

export async function verifyOwnerLedgerReaderPermissions(pool) {
  const result = await pool.query(
    "SELECT " +
    "role.rolsuper AS is_superuser, " +
    "role.rolcreatedb AS can_create_database, " +
    "role.rolcreaterole AS can_create_roles, " +
    "role.rolbypassrls AS bypasses_rls, " +
    "pg_has_role(current_user, 'orbit_ledger_reader', 'USAGE') AS can_use_reader_role, " +
    "pg_has_role(current_user, 'orbit_ledger_writer', 'MEMBER') AS member_of_writer_role, " +
    "pg_has_role(current_user, 'orbit_ledger_writer', 'USAGE') AS can_use_writer_role, " +
    "has_database_privilege(current_user, current_database(), 'CREATE') AS can_create_database_objects, " +
    "has_schema_privilege(current_user, 'orbit_deletion_ledger', 'USAGE') AS can_use_schema, " +
    "has_schema_privilege(current_user, 'orbit_deletion_ledger', 'CREATE') AS can_create_schema_objects, " +
    "has_table_privilege(current_user, 'orbit_deletion_ledger.ledger_head', 'SELECT') AS can_read_head, " +
    "has_table_privilege(current_user, 'orbit_deletion_ledger.ledger_head', 'INSERT') AS can_insert_head, " +
    "has_table_privilege(current_user, 'orbit_deletion_ledger.ledger_head', 'UPDATE') AS can_update_head, " +
    "has_table_privilege(current_user, 'orbit_deletion_ledger.ledger_head', 'DELETE') AS can_delete_head, " +
    "has_table_privilege(current_user, 'orbit_deletion_ledger.ledger_head', 'TRUNCATE') AS can_truncate_head, " +
    "has_table_privilege(current_user, 'orbit_deletion_ledger.ledger_events', 'SELECT') AS can_read_events, " +
    "has_table_privilege(current_user, 'orbit_deletion_ledger.ledger_events', 'INSERT') AS can_insert_events, " +
    "has_table_privilege(current_user, 'orbit_deletion_ledger.ledger_events', 'UPDATE') AS can_update_events, " +
    "has_table_privilege(current_user, 'orbit_deletion_ledger.ledger_events', 'DELETE') AS can_delete_events, " +
    "has_table_privilege(current_user, 'orbit_deletion_ledger.ledger_events', 'TRUNCATE') AS can_truncate_events " +
    "FROM pg_roles AS role WHERE role.rolname = current_user",
  );
  const permissions = result.rows[0];
  if (
    !permissions ||
    permissions.is_superuser ||
    permissions.can_create_database ||
    permissions.can_create_roles ||
    permissions.bypasses_rls ||
    !permissions.can_use_reader_role ||
    permissions.member_of_writer_role ||
    permissions.can_use_writer_role ||
    permissions.can_create_database_objects ||
    !permissions.can_use_schema ||
    permissions.can_create_schema_objects ||
    !permissions.can_read_head ||
    permissions.can_insert_head ||
    permissions.can_update_head ||
    permissions.can_delete_head ||
    permissions.can_truncate_head ||
    !permissions.can_read_events ||
    permissions.can_insert_events ||
    permissions.can_update_events ||
    permissions.can_delete_events ||
    permissions.can_truncate_events
  ) {
    throw new Error("OWNER_RESTORE_LEDGER_READER_PRIVILEGES_INVALID");
  }
}
