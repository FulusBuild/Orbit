import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const safeKeyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:md|json|txt|pdf|docx)$/i;

export class StorageError extends Error {
  constructor(readonly code: "invalid_key" | "not_found" | "io_error") {
    super(code);
    this.name = "StorageError";
  }
}

export type PrivateFileStorage = {
  putSource(input: {
    userId: string;
    sourceId: string;
    extension: "txt" | "md" | "pdf" | "docx" | "json";
    content: Buffer;
  }): Promise<string>;
  put(input: {
    userId: string;
    exportId: string;
    format: "markdown" | "json";
    content: string;
  }): Promise<string>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
};

/**
 * Private, local filesystem storage for development and self-hosting.
 * Place the directory outside all public web/static directories. Production
 * deployments may replace this adapter with private object storage.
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

  return {
    async putSource({ userId, sourceId, extension, content }) {
      const key = userId + "/" + sourceId + "." + extension;
      const destination = pathFor(key);
      const temporary = destination + "." + randomUUID() + ".tmp";
      try {
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
        await rename(temporary, destination);
        return key;
      } catch {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw new StorageError("io_error");
      }
    },

    async put({ userId, exportId, format, content }) {
      const extension = format === "markdown" ? "md" : "json";
      const key = userId + "/" + exportId + "." + extension;
      const destination = pathFor(key);
      const temporary = destination + "." + randomUUID() + ".tmp";
      try {
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
        await rename(temporary, destination);
        return key;
      } catch {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw new StorageError("io_error");
      }
    },

    async get(key) {
      const target = pathFor(key);
      try {
        return await readFile(target);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          throw new StorageError("not_found");
        }
        throw new StorageError("io_error");
      }
    },

    async delete(key) {
      const target = pathFor(key);
      try {
        await rm(target, { force: true });
      } catch {
        throw new StorageError("io_error");
      }
    },
  };
}
