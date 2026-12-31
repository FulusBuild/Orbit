import assert from "node:assert/strict";
import test from "node:test";
import { createS3FileStorage } from "./s3.js";

const userId = "10000000-0000-4000-8000-000000000001";

function withAwsCredentials<T>(run: () => Promise<T>): Promise<T> {
  const previousAccess = process.env.AWS_ACCESS_KEY_ID;
  const previousSecret = process.env.AWS_SECRET_ACCESS_KEY;
  const previousToken = process.env.AWS_SESSION_TOKEN;
  process.env.AWS_ACCESS_KEY_ID = "ORBIT_TEST_FENCE_ACCESS";
  process.env.AWS_SECRET_ACCESS_KEY = "test-only-fence-secret-key-for-local-signature-tests";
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

test("S3 deletion fences use SSE-KMS and can be enumerated by the worker", async () => {
  await withAwsCredentials(async () => {
    const calls: Array<{ method: string; url: URL; headers: Headers }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      calls.push({ method, url, headers });
      if (method === "HEAD") return response(null, 404);
      if (method === "PUT") return response();
      if (method === "GET" && url.searchParams.has("versions")) {
        return response(
          "<ListVersionsResult><Version><Key>_orbit%2Fdeleting%2F" +
          userId +
          "</Key><VersionId>marker-v1</VersionId></Version><IsTruncated>false</IsTruncated></ListVersionsResult>",
        );
      }
      return response(null, 500);
    };
    const storage = createS3FileStorage({
      bucket: "orbit-private-data",
      region: "us-east-1",
      kmsKeyId: "arn:aws:kms:us-east-1:111122223333:key/test-key",
      fetchImpl,
    });

    await storage.markUserDeleting(userId);
    const markerPut = calls.find((call) => call.method === "PUT");
    assert.ok(markerPut);
    assert.equal(markerPut.headers.get("x-amz-server-side-encryption"), "aws:kms");
    assert.equal(
      markerPut.headers.get("x-amz-server-side-encryption-aws-kms-key-id"),
      "arn:aws:kms:us-east-1:111122223333:key/test-key",
    );
    assert.deepEqual(await storage.listDeletingUsers(), [userId]);
  });
});
