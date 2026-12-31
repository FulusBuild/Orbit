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
  /** Permanently fences future writes for this account. Idempotent. */
  markUserDeleting(userId: string): Promise<void>;
  /** Removes every stored object (including orphaned/unindexed files) for a fenced account. */
  deleteUserObjects(userId: string): Promise<void>;
  /** Lists permanently fenced accounts whose owner-prefix purge must be retried. */
  listDeletingUsers(): Promise<string[]>;
};
