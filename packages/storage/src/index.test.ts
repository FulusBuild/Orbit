import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
