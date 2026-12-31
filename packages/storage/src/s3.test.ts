import assert from "node:assert/strict";
import test from "node:test";
import { createS3FileStorage, S3RestClient } from "./s3.js";

const userId = "10000000-0000-4000-8000-000000000001";
const sourceId = "30000000-0000-4000-8000-000000000001";
const otherSourceId = "30000000-0000-4000-8000-000000000002";

function withAwsCredentials<T>(run: () => Promise<T>): Promise<T> {
  const previousAccess = process.env.AWS_ACCESS_KEY_ID;
  const previousSecret = process.env.AWS_SECRET_ACCESS_KEY;
  const previousToken = process.env.AWS_SESSION_TOKEN;
  process.env.AWS_ACCESS_KEY_ID = "ORBIT_TEST_ACCESS";
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret-key-that-is-never-used-outside-this-test";
  delete process.env.AWS_SESSION_TOKEN;
  return run().finally(() => {
    if (previousAccess === undefined) delete process.env.AWS_ACCESS_KEY_ID;
    else process.env.AWS_ACCESS_KEY_ID = previousAccess;
    if (previousSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = previousSecret;
    if (previousToken === undefined) delete process.env.AWS_SESSION_TOKEN;
    else process.env.AWS_SESSION_TOKEN = previousToken;
  });
}

function response(body: BodyInit | null = null, status = 200): Response {
  return new Response(body, { status });
}

function requestDetails(input: RequestInfo | URL, init?: RequestInit): {
  url: URL;
  method: string;
  headers: Headers;
  body?: BodyInit | null;
} {
  const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
  return {
    url,
    method: init?.method ?? "GET",
    headers: new Headers(init?.headers),
    body: init?.body,
  };
}

test("S3 writes are signed, conditional and encrypted with SSE-KMS", async () => {
  await withAwsCredentials(async () => {
    const calls: ReturnType<typeof requestDetails>[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const details = requestDetails(input, init);
      calls.push(details);
      if (details.method === "GET" && details.url.searchParams.get("list-type") === "2") {
        assert.equal(details.url.searchParams.get("prefix"), `_orbit/deleting/${userId}`);
        assert.equal(details.url.searchParams.get("max-keys"), "1");
        return response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
      }
      if (details.method === "PUT") return response();
      return response(null, 500);
    };
    const storage = createS3FileStorage({
      bucket: "orbit-private-data",
      region: "us-east-1",
      kmsKeyId: "arn:aws:kms:us-east-1:111122223333:key/test-key",
      fetchImpl,
    });

    const key = await storage.putSource({
      userId,
      sourceId,
      extension: "txt",
      content: Buffer.from("private source bytes"),
    });

    assert.equal(key, userId + "/" + sourceId + ".txt");
    const upload = calls.find((call) => call.method === "PUT");
    assert.ok(upload);
    assert.equal(upload.url.host, "orbit-private-data.s3.us-east-1.amazonaws.com");
    assert.equal(upload.headers.get("if-none-match"), "*");
    assert.equal(upload.headers.get("x-amz-server-side-encryption"), "aws:kms");
    assert.equal(upload.headers.get("x-amz-server-side-encryption-aws-kms-key-id"), "arn:aws:kms:us-east-1:111122223333:key/test-key");
    assert.match(upload.headers.get("authorization") ?? "", /^AWS4-HMAC-SHA256 Credential=ORBIT_TEST_ACCESS\//);
    assert.match(upload.headers.get("x-amz-content-sha256") ?? "", /^[a-f0-9]{64}$/);
    assert.equal(Buffer.from(upload.body as Uint8Array).toString("utf8"), "private source bytes");
  });
});

test("S3 reads return private object bytes and map missing objects to not_found", async () => {
  await withAwsCredentials(async () => {
    const storage = createS3FileStorage({
      bucket: "orbit-private-data",
      region: "us-east-1",
      fetchImpl: async (input, init) => requestDetails(input, init).method === "GET"
        ? response(Buffer.from("private export"))
        : response(null, 500),
    });
    assert.equal(
      (await storage.get(userId + "/" + sourceId + ".txt")).toString("utf8"),
      "private export",
    );

    const missingStorage = createS3FileStorage({
      bucket: "orbit-private-data",
      region: "us-east-1",
      fetchImpl: async () => response(null, 404),
    });
    await assert.rejects(
      missingStorage.get(userId + "/" + sourceId + ".txt"),
      (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "not_found"),
    );
  });
});

test("S3 delete removes all exact-key versions and delete markers, not prefix neighbours", async () => {
  await withAwsCredentials(async () => {
    let listCount = 0;
    const deleted: string[] = [];
    const xml = "<?xml version=\"1.0\"?><ListVersionsResult>" +
      "<Version><Key>" + userId + "%2F" + sourceId + ".txt</Key><VersionId>v1</VersionId></Version>" +
      "<DeleteMarker><Key>" + userId + "%2F" + sourceId + ".txt</Key><VersionId>marker-1</VersionId></DeleteMarker>" +
      "<Version><Key>" + userId + "%2F" + otherSourceId + ".txt</Key><VersionId>keep-v1</VersionId></Version>" +
      "<IsTruncated>false</IsTruncated></ListVersionsResult>";
    const fetchImpl: typeof fetch = async (input, init) => {
      const details = requestDetails(input, init);
      if (details.method === "GET" && details.url.searchParams.has("versions")) {
        listCount += 1;
        return response(listCount === 1 ? xml : "<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>");
      }
      if (details.method === "DELETE") {
        deleted.push(details.url.searchParams.get("versionId") ?? "missing-version");
        return response(null, 204);
      }
      if (details.method === "PUT") return response();
      return response(null, 500);
    };
    const storage = createS3FileStorage({
      bucket: "orbit-private-data",
      region: "us-east-1",
      fetchImpl,
    });

    await storage.delete(userId + "/" + sourceId + ".txt");

    assert.deepEqual(deleted.sort(), ["marker-1", "v1"]);
    assert.equal(listCount, 2);
  });
});

test("S3 account purge paginates versions under only the target owner prefix", async () => {
  await withAwsCredentials(async () => {
    const deleted: string[] = [];
    const pageRequests: URL[] = [];
    let verificationRead = false;
    let initialPageRead = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const details = requestDetails(input, init);
      const url = details.url;
      if (details.method === "GET" && url.searchParams.get("list-type") === "2") {
        assert.equal(url.searchParams.get("prefix"), `_orbit/deleting/${userId}`);
        return response("<ListBucketResult><Contents><Key>_orbit/deleting/" + userId + "</Key></Contents></ListBucketResult>");
      }
      if (details.method === "GET" && url.searchParams.has("versions")) {
        pageRequests.push(url);
        if (!url.searchParams.has("key-marker")) {
          initialPageRead += 1;
          if (initialPageRead > 1) {
            verificationRead = true;
            return response("<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>");
          }
          const pageOne = "<ListVersionsResult>" +
            "<Version><Key>" + userId + "%2F" + sourceId + ".txt</Key><VersionId>v1</VersionId></Version>" +
            "<IsTruncated>true</IsTruncated>" +
            "<NextKeyMarker>" + userId + "%2F" + sourceId + ".txt</NextKeyMarker>" +
            "<NextVersionIdMarker>v1</NextVersionIdMarker></ListVersionsResult>";
          return response(pageOne);
        }
        if (url.searchParams.get("key-marker") === userId + "/" + sourceId + ".txt") {
          const pageTwo = "<ListVersionsResult>" +
            "<DeleteMarker><Key>" + userId + "%2F" + otherSourceId + ".txt</Key><VersionId>marker-2</VersionId></DeleteMarker>" +
            "<IsTruncated>false</IsTruncated></ListVersionsResult>";
          return response(pageTwo);
        }
        verificationRead = true;
        return response("<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>");
      }
      if (details.method === "DELETE") {
        deleted.push(url.searchParams.get("versionId") ?? "missing-version");
        return response(null, 204);
      }
      if (details.method === "PUT") return response();
      return response(null, 500);
    };
    const storage = createS3FileStorage({
      bucket: "orbit-private-data",
      region: "us-east-1",
      fetchImpl,
    });

    await storage.markUserDeleting(userId);
    await storage.deleteUserObjects(userId);

    assert.deepEqual(deleted.sort(), ["marker-2", "v1"]);
    assert.equal(pageRequests.length, 3);
    assert.equal(verificationRead, true);
    assert.ok(pageRequests.every((url) => url.searchParams.get("prefix") === userId + "/"));
  });
});

test("S3 account purge fails closed until its deletion marker exists", async () => {
  await withAwsCredentials(async () => {
    const storage = createS3FileStorage({
      bucket: "orbit-private-data",
      region: "us-east-1",
      fetchImpl: async () => response(null, 404),
    });
    await assert.rejects(
      storage.deleteUserObjects(userId),
      (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "io_error"),
    );
  });
});

test("SigV4 matches the published AWS S3 canonical-signature example", async () => {
  await withAwsCredentials(async () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    let authorization = "";
    const client = new S3RestClient({
      bucket: "examplebucket",
      region: "us-east-1",
      endpoint: "https://s3.amazonaws.com",
      forcePathStyle: false,
      nowProvider: () => new Date("2013-05-24T00:00:00.000Z"),
      fetchImpl: async (_input, init) => {
        authorization = new Headers(init?.headers).get("authorization") ?? "";
        return response(null, 200);
      },
    });
    await client.send("GET", undefined, [["lifecycle", ""]]);
    assert.equal(
      authorization,
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
    );
  });
});

test("S3 upload racing with an account deletion fence is purged and rejected", async () => {
  await withAwsCredentials(async () => {
    let markerWritten = false;
    let markerChecks = 0;
    let versionLists = 0;
    const deleted: string[] = [];
    const objectKey = userId + "/" + sourceId + ".txt";

    const fetchImpl: typeof fetch = async (input, init) => {
      const details = requestDetails(input, init);
      if (details.method === "GET" && details.url.searchParams.get("list-type") === "2") {
        markerChecks += 1;
        assert.equal(details.url.searchParams.get("prefix"), "_orbit/deleting/" + userId);
        return response(markerWritten
          ? "<ListBucketResult><Contents><Key>_orbit/deleting/" + userId + "</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>"
          : "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
      }

      if (details.method === "PUT" && details.url.pathname.endsWith("/" + objectKey)) {
        // Simulate another deletion worker publishing the permanent fence
        // after this upload's preflight check but before its postflight check.
        markerWritten = true;
        return response();
      }

      if (details.method === "GET" && details.url.searchParams.has("versions")) {
        versionLists += 1;
        return response(versionLists === 1
          ? "<ListVersionsResult><Version><Key>" + userId + "%2F" + sourceId + ".txt</Key><VersionId>late-upload-v1</VersionId></Version><IsTruncated>false</IsTruncated></ListVersionsResult>"
          : "<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>");
      }

      if (details.method === "DELETE") {
        deleted.push(details.url.searchParams.get("versionId") ?? "missing-version");
        return response(null, 204);
      }
      return response(null, 500);
    };

    const storage = createS3FileStorage({
      bucket: "orbit-private-data",
      region: "us-east-1",
      fetchImpl,
    });

    await assert.rejects(
      storage.putSource({
        userId,
        sourceId,
        extension: "txt",
        content: Buffer.from("late private source bytes"),
      }),
      (error: unknown) => Boolean(
        error && typeof error === "object" && "code" in error && error.code === "io_error",
      ),
    );

    assert.equal(markerChecks, 2, "the owner fence is checked before and after publishing");
    assert.equal(versionLists, 2, "the racing object is purged and the empty prefix is verified");
    assert.deepEqual(deleted, ["late-upload-v1"]);
  });
});
