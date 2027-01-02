import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalFileStorage, StorageError } from "./index.js";

test("stores, reads and deletes private export bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbit-storage-"));
  const storage = createLocalFileStorage(root);
  const userId = "10000000-0000-4000-8000-000000000001";
  const exportId = "20000000-0000-4000-8000-000000000001";
  try {
    const key = await storage.put({ userId, exportId, format: "markdown", content: "# Private export" });
    assert.equal(key, `${userId}/${exportId}.md`);
    assert.equal((await storage.get(key)).toString("utf8"), "# Private export");
    await storage.delete(key);
    await assert.rejects(storage.get(key), (error: unknown) => error instanceof StorageError && error.code === "not_found");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stores local private files and owner directories with restrictive permissions", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbit-storage-permissions-"));
  const storage = createLocalFileStorage(root);
  const userId = "10000000-0000-4000-8000-000000000031";
  const sourceId = "30000000-0000-4000-8000-000000000031";
  try {
    const key = await storage.putSource({
      userId,
      sourceId,
      extension: "txt",
      content: Buffer.from("permission check"),
    });
    const fileMetadata = await stat(join(root, key));
    const ownerDirectoryMetadata = await stat(join(root, userId));
    assert.equal(fileMetadata.mode & 0o777, 0o600);
    assert.equal(ownerDirectoryMetadata.mode & 0o777, 0o700);

    const reopened = createLocalFileStorage(root);
    assert.equal((await reopened.get(key)).toString("utf8"), "permission check");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects path traversal and unexpected storage keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbit-storage-"));
  const storage = createLocalFileStorage(root);
  try {
    await assert.rejects(storage.get("../../secrets.txt"), (error: unknown) => error instanceof StorageError && error.code === "invalid_key");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses opaque deterministic owner/export key names", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbit-storage-"));
  const storage = createLocalFileStorage(root);
  const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const exportId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  try {
    const key = await storage.put({ userId, exportId, format: "json", content: "{}" });
    assert.equal(key, `${userId}/${exportId}.json`);
    const bytes = await readFile(join(root, key));
    assert.equal(bytes.toString("utf8"), "{}");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stores and reads original sources using private opaque keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbit-source-storage-"));
  const storage = createLocalFileStorage(root);
  const userId = "10000000-0000-4000-8000-000000000001";
  const sourceId = "30000000-0000-4000-8000-000000000001";
  const content = Buffer.from("A private source file", "utf8");
  try {
    const key = await storage.putSource({
      userId,
      sourceId,
      extension: "txt",
      content,
    });
    assert.equal(key, `${userId}/${sourceId}.txt`);
    assert.deepEqual(await storage.get(key), content);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("removes a temporary source file when publishing to storage fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbit-source-storage-failure-"));
  const storage = createLocalFileStorage(root);
  const userId = "10000000-0000-4000-8000-000000000001";
  const sourceId = "30000000-0000-4000-8000-000000000001";
  const userDirectory = join(root, userId);
  const blockedDestination = join(userDirectory, sourceId + ".txt");

  try {
    await mkdir(blockedDestination, { recursive: true });
    await writeFile(join(blockedDestination, "sentinel"), "keep this directory intact");

    await assert.rejects(
      storage.putSource({
        userId,
        sourceId,
        extension: "txt",
        content: Buffer.from("temporary source bytes"),
      }),
      (error: unknown) => error instanceof StorageError && error.code === "io_error",
    );

    assert.deepEqual(await readdir(userDirectory), [sourceId + ".txt"]);
    assert.equal(
      await readFile(join(blockedDestination, "sentinel"), "utf8"),
      "keep this directory intact",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("account deletion fences future local writes and removes orphaned files", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbit-storage-account-delete-"));
  const storage = createLocalFileStorage(root);
  const userId = "10000000-0000-4000-8000-000000000099";
  const sourceId = "30000000-0000-4000-8000-000000000099";
  const exportId = "20000000-0000-4000-8000-000000000099";
  const orphanId = "40000000-0000-4000-8000-000000000099";
  try {
    const sourceKey = await storage.putSource({
      userId,
      sourceId,
      extension: "txt",
      content: Buffer.from("source bytes"),
    });
    const exportKey = await storage.put({
      userId,
      exportId,
      format: "json",
      content: "{}",
    });
    // Simulate a file published before a DB insert failed.
    const orphanKey = `${userId}/${orphanId}.pdf`;
    await mkdir(join(root, userId), { recursive: true });
    await writeFile(join(root, orphanKey), "orphan bytes");

    await storage.markUserDeleting(userId);
    await storage.markUserDeleting(userId);
    const reopenedStorage = createLocalFileStorage(root);
    await assert.rejects(
      reopenedStorage.putSource({
        userId,
        sourceId: "30000000-0000-4000-8000-000000000100",
        extension: "txt",
        content: Buffer.from("late source"),
      }),
      (error: unknown) => error instanceof StorageError && error.code === "io_error",
    );
    await assert.rejects(
      storage.put({
        userId,
        exportId: "20000000-0000-4000-8000-000000000100",
        format: "json",
        content: "{}",
      }),
      (error: unknown) => error instanceof StorageError && error.code === "io_error",
    );

    await storage.deleteUserObjects(userId);
    await storage.deleteUserObjects(userId);
    for (const key of [sourceKey, exportKey, orphanKey]) {
      await assert.rejects(
        storage.get(key),
        (error: unknown) => error instanceof StorageError && error.code === "not_found",
      );
    }
    await assert.rejects(
      storage.deleteUserObjects("10000000-0000-4000-8000-000000000098"),
      (error: unknown) => error instanceof StorageError && error.code === "io_error",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local storage retries identical object bytes but never overwrites conflicting content", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbit-storage-create-only-"));
  const storage = createLocalFileStorage(root);
  const userId = "10000000-0000-4000-8000-000000000121";
  const sourceId = "30000000-0000-4000-8000-000000000121";
  const key = userId + "/" + sourceId + ".txt";
  const original = Buffer.from("first committed source bytes");
  try {
    assert.equal(await storage.putSource({
      userId, sourceId, extension: "txt", content: original,
    }), key);
    assert.equal(await storage.putSource({
      userId, sourceId, extension: "txt", content: original,
    }), key);
    await assert.rejects(
      storage.putSource({
        userId, sourceId, extension: "txt", content: Buffer.from("different retry payload"),
      }),
      (error: unknown) => error instanceof StorageError && error.code === "io_error",
    );
    assert.deepEqual(await storage.get(key), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
