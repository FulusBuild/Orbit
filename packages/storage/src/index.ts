import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createS3FileStorage, type S3FileStorageOptions } from "./s3.js";
import { StorageError } from "./contract.js";
import type { PrivateFileStorage } from "./contract.js";
export { StorageError } from "./contract.js";
export type { PrivateFileStorage } from "./contract.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const safeKeyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:md|json|txt|pdf|docx)$/i;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type PrivateFileStorageConfig =
  | { driver: "local"; rootDirectory?: string }
  | ({ driver: "s3" } & S3FileStorageOptions);

function assertUuid(value: string): void {
  if (!uuidPattern.test(value)) throw new StorageError("invalid_key");
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

async function isPrivateDirectory(directory: string): Promise<boolean> {
  let metadata;
  try {
    metadata = await lstat(directory);
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw new StorageError("io_error");
  }
  if (
    metadata.isSymbolicLink() ||
    !metadata.isDirectory() ||
    (metadata.mode & 0o700) !== 0o700 ||
    (metadata.mode & 0o077) !== 0
  ) {
    throw new StorageError("io_error");
  }
  return true;
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeExclusiveDurably(path: string, content: Buffer | string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function createPrivateFileStorage(config: PrivateFileStorageConfig): PrivateFileStorage {
  if (config.driver === "s3") {
    const { driver: _driver, ...options } = config;
    return createS3FileStorage(options);
  }
  return createLocalFileStorage(config.rootDirectory);
}

/**
 * Private local filesystem storage for development and tests.
 * Keep its root outside every public web/static directory.
 */
export function createLocalFileStorage(rootDirectory?: string): PrivateFileStorage {
  const configuredRoot = rootDirectory ?? process.env.ORBIT_STORAGE_DIR;
  const root = resolve(packageRoot, configuredRoot ?? ".orbit-storage");

  function pathFor(key: string): string {
    if (!safeKeyPattern.test(key)) throw new StorageError("invalid_key");
    const fullPath = resolve(root, key);
    const rel = relative(root, fullPath);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new StorageError("invalid_key");
    return fullPath;
  }

  function deletionMarkerFor(userId: string): string {
    assertUuid(userId);
    return resolve(root, ".orbit-deleting", userId);
  }

  async function userIsDeleting(userId: string): Promise<boolean> {
    if (!await isPrivateDirectory(root)) return false;
    const markerDirectory = resolve(root, ".orbit-deleting");
    if (!await isPrivateDirectory(markerDirectory)) return false;
    const marker = deletionMarkerFor(userId);
    try {
      const metadata = await lstat(marker);
      if (metadata.isSymbolicLink() || !metadata.isFile() || (metadata.mode & 0o077) !== 0) {
        throw new StorageError("io_error");
      }
      await readFile(marker);
      return true;
    } catch (error) {
      if (error instanceof StorageError) throw error;
      if (isMissingFile(error)) return false;
      throw new StorageError("io_error");
    }
  }

  async function assertUserWritable(userId: string): Promise<void> {
    if (await userIsDeleting(userId)) throw new StorageError("io_error");
  }

  async function publishFile(temporary: string, destination: string, userId: string): Promise<void> {
    try {
      // link() publishes atomically without replacing an existing destination.
      // This matches S3 If-None-Match: * semantics for retries and key collisions.
      await link(temporary, destination);
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") {
        throw error;
      }
      const metadata = await lstat(destination);
      if (metadata.isSymbolicLink() || !metadata.isFile() || (metadata.mode & 0o077) !== 0) {
        throw new StorageError("io_error");
      }
      const [existing, incoming] = await Promise.all([
        readFile(destination),
        readFile(temporary),
      ]);
      if (!existing.equals(incoming)) throw new StorageError("io_error");
    }
    await rm(temporary, { force: true });
    // Persist the directory entry before reporting that a file was stored.
    await syncDirectory(dirname(destination));

    // A deletion can race an upload that started before the marker was written.
    // The post-publish check closes that race; account deletion also performs a
    // prefix-wide purge after fencing writes.
    if (await userIsDeleting(userId)) {
      await rm(destination, { force: true }).catch(() => undefined);
      await syncDirectory(dirname(destination)).catch(() => undefined);
      throw new StorageError("io_error");
    }
  }

  return {
    async putSource({ userId, sourceId, extension, content }) {
      assertUuid(userId);
      assertUuid(sourceId);
      await assertUserWritable(userId);
      const key = userId + "/" + sourceId + "." + extension;
      const destination = pathFor(key);
      const temporary = destination + "." + randomUUID() + ".tmp";
      try {
        await mkdir(root, { recursive: true, mode: 0o700 });
        if (!await isPrivateDirectory(root)) throw new StorageError("io_error");
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        if (!await isPrivateDirectory(dirname(destination))) throw new StorageError("io_error");
        await syncDirectory(root);
        await writeExclusiveDurably(temporary, content);
        await publishFile(temporary, destination, userId);
        return key;
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        if (error instanceof StorageError) throw error;
        throw new StorageError("io_error");
      }
    },

    async put({ userId, exportId, format, content }) {
      assertUuid(userId);
      assertUuid(exportId);
      await assertUserWritable(userId);
      const extension = format === "markdown" ? "md" : "json";
      const key = userId + "/" + exportId + "." + extension;
      const destination = pathFor(key);
      const temporary = destination + "." + randomUUID() + ".tmp";
      try {
        await mkdir(root, { recursive: true, mode: 0o700 });
        if (!await isPrivateDirectory(root)) throw new StorageError("io_error");
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        if (!await isPrivateDirectory(dirname(destination))) throw new StorageError("io_error");
        await syncDirectory(root);
        await writeExclusiveDurably(temporary, content);
        await publishFile(temporary, destination, userId);
        return key;
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        if (error instanceof StorageError) throw error;
        throw new StorageError("io_error");
      }
    },

    async get(key) {
      const target = pathFor(key);
      const userDirectory = dirname(target);
      if (!await isPrivateDirectory(root) || !await isPrivateDirectory(userDirectory)) {
        throw new StorageError("not_found");
      }
      try {
        const metadata = await lstat(target);
        if (metadata.isSymbolicLink() || !metadata.isFile() || (metadata.mode & 0o077) !== 0) {
          throw new StorageError("io_error");
        }
        return await readFile(target);
      } catch (error) {
        if (error instanceof StorageError) throw error;
        if (isMissingFile(error)) throw new StorageError("not_found");
        throw new StorageError("io_error");
      }
    },

    async delete(key) {
      const target = pathFor(key);
      const userDirectory = dirname(target);
      if (!await isPrivateDirectory(root)) return;
      if (!await isPrivateDirectory(userDirectory)) return;
      try {
        const metadata = await lstat(target).catch((error) => {
          if (isMissingFile(error)) return null;
          throw error;
        });
        if (!metadata) return;
        if (metadata.isSymbolicLink() || !metadata.isFile() || (metadata.mode & 0o077) !== 0) {
          throw new StorageError("io_error");
        }
        await rm(target);
        await syncDirectory(userDirectory);
      } catch {
        throw new StorageError("io_error");
      }
    },

    async markUserDeleting(userId) {
      const marker = deletionMarkerFor(userId);
      try {
        await mkdir(root, { recursive: true, mode: 0o700 });
        if (!await isPrivateDirectory(root)) throw new StorageError("io_error");
        const markerDirectory = dirname(marker);
        await mkdir(markerDirectory, { recursive: true, mode: 0o700 });
        if (!await isPrivateDirectory(markerDirectory)) throw new StorageError("io_error");
        await syncDirectory(root);
        try {
          await writeExclusiveDurably(marker, new Date().toISOString());
          await syncDirectory(markerDirectory);
        } catch (error) {
          if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") {
            throw error;
          }
          const metadata = await lstat(marker);
          if (metadata.isSymbolicLink() || !metadata.isFile() || (metadata.mode & 0o077) !== 0) {
            throw new StorageError("io_error");
          }
        }
      } catch {
        throw new StorageError("io_error");
      }
    },

    async deleteUserObjects(userId) {
      const marker = deletionMarkerFor(userId);
      if (!await userIsDeleting(userId)) throw new StorageError("io_error");
      const userDirectory = resolve(root, userId);
      const rel = relative(root, userDirectory);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new StorageError("invalid_key");
      if (!await isPrivateDirectory(userDirectory)) return;
      try {
        await rm(userDirectory, { recursive: true, force: true });
        await syncDirectory(root);
      } catch {
        throw new StorageError("io_error");
      }
      // Keep the small deletion marker permanently so no late upload/export can
      // recreate private bytes for an account whose identity has been removed.
      void marker;
    },

  };
}

export { S3DeletionLedger, type DeletionIntent, type S3DeletionLedgerOptions } from "./deletion-ledger.js";

export { LocalPostgresDeletionLedger, type LocalPostgresDeletionLedgerOptions } from "./local-postgres-deletion-ledger.js";
