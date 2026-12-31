import { createHash, createHmac } from "node:crypto";
import { StorageError, type PrivateFileStorage } from "./contract.js";

type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: number;
};

export type S3FileStorageOptions = {
  bucket: string;
  region: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  kmsKeyId?: string;
  fetchImpl?: typeof fetch;
  nowProvider?: () => Date;
};

type S3Version = { key: string; versionId: string };
type S3VersionPage = {
  versions: S3Version[];
  truncated: boolean;
  nextKeyMarker?: string;
  nextVersionIdMarker?: string;
};

const RETRYABLE_STATUSES = new Set([409, 429, 500, 502, 503, 504]);

function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) =>
    "%" + character.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function canonicalQuery(entries: Array<[string, string]>): string {
  return entries
    .map(([key, value]) => [awsEncode(key), awsEncode(value)] as const)
    .sort(([aKey, aValue], [bKey, bValue]) => {
      if (aKey !== bKey) return aKey < bKey ? -1 : 1;
      return aValue === bValue ? 0 : aValue < bValue ? -1 : 1;
    })
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

function signingKey(secret: string, date: string, region: string): Buffer {
  const dateKey = hmac("AWS4" + secret, date);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, "s3");
  return hmac(serviceKey, "aws4_request");
}

function xmlText(block: string, name: string): string | undefined {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = block.match(new RegExp(`<${escapedName}(?:\\s[^>]*)?>([\\s\\S]*?)</${escapedName}>`));
  if (!match) return undefined;
  return match[1]
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#x([0-9a-f]+);/gi, (_whole, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_whole, decimal: string) => String.fromCodePoint(Number.parseInt(decimal, 10)));
}

function decodeListedKey(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new StorageError("io_error");
  }
}

function parseVersionPage(xml: string): S3VersionPage {
  const versions: S3Version[] = [];
  const blocks = xml.matchAll(/<(Version|DeleteMarker)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g);
  for (const match of blocks) {
    const block = match[2];
    const key = xmlText(block, "Key");
    const versionId = xmlText(block, "VersionId");
    if (key === undefined || versionId === undefined) throw new StorageError("io_error");
    versions.push({ key: decodeListedKey(key), versionId });
  }

  const truncated = xmlText(xml, "IsTruncated") === "true";
  const nextKey = xmlText(xml, "NextKeyMarker");
  const nextVersion = xmlText(xml, "NextVersionIdMarker");
  return {
    versions,
    truncated,
    ...(nextKey !== undefined ? { nextKeyMarker: decodeListedKey(nextKey) } : {}),
    ...(nextVersion !== undefined ? { nextVersionIdMarker: nextVersion } : {}),
  };
}

function credentialFromJson(value: unknown): AwsCredentials {
  if (!value || typeof value !== "object") throw new StorageError("io_error");
  const record = value as Record<string, unknown>;
  if (
    typeof record.AccessKeyId !== "string" ||
    typeof record.SecretAccessKey !== "string" ||
    typeof record.Token !== "string"
  ) {
    throw new StorageError("io_error");
  }
  const expiration = typeof record.Expiration === "string"
    ? Date.parse(record.Expiration)
    : undefined;
  if (expiration !== undefined && (!Number.isFinite(expiration) || expiration <= Date.now())) {
    throw new StorageError("io_error");
  }
  return {
    accessKeyId: record.AccessKeyId,
    secretAccessKey: record.SecretAccessKey,
    sessionToken: record.Token,
    ...(expiration !== undefined ? { expiration } : {}),
  };
}

function createCredentialProvider(fetchImpl: typeof fetch): () => Promise<AwsCredentials> {
  let cached: AwsCredentials | undefined;

  return async () => {
    if (cached && (!cached.expiration || cached.expiration - Date.now() > 120_000)) return cached;

    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    if (accessKeyId && secretAccessKey) {
      cached = {
        accessKeyId,
        secretAccessKey,
        ...(process.env.AWS_SESSION_TOKEN ? { sessionToken: process.env.AWS_SESSION_TOKEN } : {}),
      };
      return cached;
    }
    if (accessKeyId || secretAccessKey) throw new StorageError("io_error");

    // ECS/Fargate task roles expose short-lived credentials through this
    // fixed link-local endpoint. Never accept an arbitrary metadata URL.
    const relativeUri = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    if (!relativeUri || !/^\/v2\/credentials\/[A-Za-z0-9-]+$/.test(relativeUri)) {
      throw new StorageError("io_error");
    }
    const headers: Record<string, string> = {};
    if (process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN) {
      headers.authorization = process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    }
    const response = await fetchImpl(`http://169.254.170.2${relativeUri}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new StorageError("io_error");
    cached = credentialFromJson(await response.json());
    return cached;
  };
}

export class S3RestClient {
  private readonly endpoint: URL;
  private readonly forcePathStyle: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly credentials: () => Promise<AwsCredentials>;

  constructor(private readonly options: S3FileStorageOptions) {
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(options.bucket) ||
        options.bucket.includes("..") ||
        !/^[a-z0-9-]+$/.test(options.region)) {
      throw new StorageError("io_error");
    }
    this.endpoint = new URL(options.endpoint ?? `https://s3.${options.region}.amazonaws.com`);
    if (this.endpoint.protocol !== "https:" && process.env.NODE_ENV === "production") {
      throw new StorageError("io_error");
    }
    if (this.endpoint.username || this.endpoint.password || this.endpoint.search || this.endpoint.hash) {
      throw new StorageError("io_error");
    }
    this.forcePathStyle = options.forcePathStyle ?? (Boolean(options.endpoint) || options.bucket.includes("."));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.credentials = createCredentialProvider(this.fetchImpl);
  }

  private buildUrl(key: string | undefined, entries: Array<[string, string]>): URL {
    const url = new URL(this.endpoint.origin);
    const basePath = this.endpoint.pathname.replace(/\/+$/, "");
    const bucketPath = this.forcePathStyle ? `/${awsEncode(this.options.bucket)}` : "";
    const objectPath = key
      ? "/" + key.split("/").map(awsEncode).join("/")
      : "";
    url.pathname = `${basePath}${bucketPath}${objectPath}` || "/";
    const query = canonicalQuery(entries);
    url.search = query ? `?${query}` : "";
    if (!this.forcePathStyle && this.endpoint.hostname !== `s3.${this.options.region}.amazonaws.com`) {
      url.host = `${this.options.bucket}.${this.endpoint.host}`;
    } else if (!this.forcePathStyle) {
      url.host = `${this.options.bucket}.s3.${this.options.region}.amazonaws.com`;
    }
    return url;
  }

  async send(
    method: "GET" | "HEAD" | "PUT" | "DELETE",
    key?: string,
    query: Array<[string, string]> = [],
    body?: Buffer,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const url = this.buildUrl(key, query);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const credentials = await this.credentials();
      const now = this.options.nowProvider?.() ?? new Date();
      const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
      const dateStamp = amzDate.slice(0, 8);
      const payloadHash = sha256(body ?? Buffer.alloc(0));
      const signed: Record<string, string> = {
        host: url.host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
      };
      if (credentials.sessionToken) signed["x-amz-security-token"] = credentials.sessionToken;
      for (const [name, value] of Object.entries(extraHeaders)) signed[name.toLowerCase()] = value.trim().replace(/\s+/g, " ");

      const names = Object.keys(signed).sort();
      const canonicalHeaders = names.map((name) => `${name}:${signed[name]}\n`).join("");
      const signedHeaders = names.join(";");
      const canonicalRequest = [
        method,
        url.pathname,
        url.search.slice(1),
        canonicalHeaders,
        signedHeaders,
        payloadHash,
      ].join("\n");
      const scope = `${dateStamp}/${this.options.region}/s3/aws4_request`;
      const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDate,
        scope,
        sha256(canonicalRequest),
      ].join("\n");
      const signature = createHmac("sha256", signingKey(credentials.secretAccessKey, dateStamp, this.options.region))
        .update(stringToSign)
        .digest("hex");
      const authorization = `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

      const headers: Record<string, string> = {
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        authorization,
        ...extraHeaders,
      };
      if (credentials.sessionToken) headers["x-amz-security-token"] = credentials.sessionToken;

      const response = await this.fetchImpl(url, {
        method,
        headers,
        ...(body ? { body } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      if (RETRYABLE_STATUSES.has(response.status) && attempt < 2) {
        await response.body?.cancel().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 100 * (2 ** attempt)));
        continue;
      }
      return response;
    }
    throw new StorageError("io_error");
  }
}

function assertUuid(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new StorageError("invalid_key");
  }
}

const storageKeyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:md|json|txt|pdf|docx)$/i;

export function createS3FileStorage(options: S3FileStorageOptions): PrivateFileStorage {
  const client = new S3RestClient(options);

  async function listVersionPage(
    prefix: string,
    keyMarker?: string,
    versionIdMarker?: string,
  ): Promise<S3VersionPage> {
    const query: Array<[string, string]> = [
      ["versions", ""],
      ["prefix", prefix],
      ["max-keys", "1000"],
      ["encoding-type", "url"],
    ];
    if (keyMarker !== undefined) query.push(["key-marker", keyMarker]);
    if (versionIdMarker !== undefined) query.push(["version-id-marker", versionIdMarker]);
    const response = await client.send("GET", undefined, query);
    if (!response.ok) throw new StorageError("io_error");
    return parseVersionPage(await response.text());
  }

  async function deleteListedVersions(prefix: string, exactKey?: string): Promise<void> {
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    const seenMarkers = new Set<string>();

    for (let pageCount = 0; pageCount < 10_000; pageCount += 1) {
      const page = await listVersionPage(prefix, keyMarker, versionIdMarker);
      for (const version of page.versions) {
        if (exactKey !== undefined && version.key !== exactKey) continue;
        if (!version.key.startsWith(prefix)) throw new StorageError("io_error");
        const response = await client.send("DELETE", version.key, [["versionId", version.versionId]]);
        if (!response.ok && response.status !== 404) throw new StorageError("io_error");
      }
      if (!page.truncated) return;
      if (page.nextKeyMarker === undefined) throw new StorageError("io_error");
      const marker = page.nextKeyMarker + String.fromCharCode(0) + (page.nextVersionIdMarker ?? "");
      if (seenMarkers.has(marker)) throw new StorageError("io_error");
      seenMarkers.add(marker);
      keyMarker = page.nextKeyMarker;
      versionIdMarker = page.nextVersionIdMarker;
    }
    throw new StorageError("io_error");
  }

  async function hasVersion(prefix: string): Promise<boolean> {
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    const seenMarkers = new Set<string>();

    for (let pageCount = 0; pageCount < 10_000; pageCount += 1) {
      const page = await listVersionPage(prefix, keyMarker, versionIdMarker);
      if (page.versions.some((version) => version.key.startsWith(prefix))) return true;
      if (!page.truncated) return false;
      if (page.nextKeyMarker === undefined) throw new StorageError("io_error");
      const marker = page.nextKeyMarker + String.fromCharCode(0) + (page.nextVersionIdMarker ?? "");
      if (seenMarkers.has(marker)) throw new StorageError("io_error");
      seenMarkers.add(marker);
      keyMarker = page.nextKeyMarker;
      versionIdMarker = page.nextVersionIdMarker;
    }
    throw new StorageError("io_error");
  }

  async function removeAllVersions(prefix: string, exactKey?: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await deleteListedVersions(prefix, exactKey);
      if (!await hasVersion(prefix)) return;
    }
    throw new StorageError("io_error");
  }

  async function userIsDeleting(userId: string): Promise<boolean> {
    const marker = `_orbit/deleting/${userId}`;
    // List only this exact marker key. A missing HeadObject can return 403
    // unless the role has unscoped s3:ListBucket; the prefix query permits
    // a narrowly scoped bucket-level permission instead.
    const response = await client.send("GET", undefined, [
      ["list-type", "2"],
      ["prefix", marker],
      ["max-keys", "1"],
    ]);
    if (!response.ok) throw new StorageError("io_error");
    const xml = await response.text();
    for (const match of xml.matchAll(/<Contents(?:\\s[^>]*)?>([\\s\\S]*?)<\\/Contents>/g)) {
      if (xmlText(match[1], "Key") === marker) return true;
    }
    return false;
  }

  async function writeObject(key: string, content: Buffer): Promise<void> {
    const headers: Record<string, string> = { "if-none-match": "*" };
    if (options.kmsKeyId) {
      headers["x-amz-server-side-encryption"] = "aws:kms";
      headers["x-amz-server-side-encryption-aws-kms-key-id"] = options.kmsKeyId;
    }
    const response = await client.send("PUT", key, [], content, headers);
    if (response.status === 412) {
      const existing = await readObject(key);
      if (existing.equals(content)) return;
      throw new StorageError("io_error");
    }
    if (!response.ok) throw new StorageError("io_error");
  }

  async function readObject(key: string): Promise<Buffer> {
    const response = await client.send("GET", key);
    if (response.status === 404) throw new StorageError("not_found");
    if (!response.ok) throw new StorageError("io_error");
    return Buffer.from(await response.arrayBuffer());
  }

  return {
    async putSource({ userId, sourceId, extension, content }) {
      assertUuid(userId);
      assertUuid(sourceId);
      const key = `${userId}/${sourceId}.${extension}`;
      if (!storageKeyPattern.test(key)) throw new StorageError("invalid_key");
      if (await userIsDeleting(userId)) throw new StorageError("io_error");
      await writeObject(key, content);
      if (await userIsDeleting(userId)) {
        await removeAllVersions(key, key);
        throw new StorageError("io_error");
      }
      return key;
    },

    async put({ userId, exportId, format, content }) {
      assertUuid(userId);
      assertUuid(exportId);
      const extension = format === "markdown" ? "md" : "json";
      const key = `${userId}/${exportId}.${extension}`;
      if (!storageKeyPattern.test(key)) throw new StorageError("invalid_key");
      if (await userIsDeleting(userId)) throw new StorageError("io_error");
      await writeObject(key, Buffer.from(content, "utf8"));
      if (await userIsDeleting(userId)) {
        await removeAllVersions(key, key).catch(() => undefined);
        throw new StorageError("io_error");
      }
      return key;
    },

    get(key) {
      if (!storageKeyPattern.test(key)) throw new StorageError("invalid_key");
      return readObject(key);
    },

    async delete(key) {
      if (!storageKeyPattern.test(key)) throw new StorageError("invalid_key");
      await removeAllVersions(key, key);
    },

    async markUserDeleting(userId) {
      assertUuid(userId);
      const key = `_orbit/deleting/${userId}`;
      const headers: Record<string, string> = { "if-none-match": "*" };
      if (options.kmsKeyId) {
        headers["x-amz-server-side-encryption"] = "aws:kms";
        headers["x-amz-server-side-encryption-aws-kms-key-id"] = options.kmsKeyId;
      }
      const response = await client.send("PUT", key, [], Buffer.from(new Date().toISOString()), headers);
      if (response.status === 412) return;
      if (!response.ok) throw new StorageError("io_error");
    },

    async deleteUserObjects(userId) {
      assertUuid(userId);
      if (!await userIsDeleting(userId)) throw new StorageError("io_error");
      await removeAllVersions(`${userId}/`);
    },

    async listDeletingUsers() {
      const prefix = "_orbit/deleting/";
      let keyMarker: string | undefined;
      let versionIdMarker: string | undefined;
      const seenMarkers = new Set<string>();
      const users = new Set<string>();

      for (let pageCount = 0; pageCount < 10_000; pageCount += 1) {
        const page = await listVersionPage(prefix, keyMarker, versionIdMarker);
        for (const version of page.versions) {
          if (!version.key.startsWith(prefix)) throw new StorageError("io_error");
          const userId = version.key.slice(prefix.length);
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) {
            throw new StorageError("io_error");
          }
          users.add(userId);
        }
        if (!page.truncated) return [...users].sort();
        if (page.nextKeyMarker === undefined) throw new StorageError("io_error");
        const marker = page.nextKeyMarker + String.fromCharCode(0) + (page.nextVersionIdMarker ?? "");
        if (seenMarkers.has(marker)) throw new StorageError("io_error");
        seenMarkers.add(marker);
        keyMarker = page.nextKeyMarker;
        versionIdMarker = page.nextVersionIdMarker;
      }
      throw new StorageError("io_error");
    },
  };
}
