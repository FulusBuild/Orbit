function parseLoopbackHttpEndpoint(value) {
  if (typeof value !== "string" || !value) return null;
  let endpoint;
  try {
    endpoint = new URL(value);
  } catch {
    return null;
  }
  const host = endpoint.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (endpoint.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "::1"].includes(host) ||
      endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash ||
      (endpoint.pathname !== "/" && endpoint.pathname !== "")) {
    return null;
  }
  return endpoint.origin;
}

export function resolveRestoreS3Mode({
  allowLocalS3,
  nodeEnv,
  dataEndpoint,
  ledgerEndpoint,
}) {
  if (!allowLocalS3) return { localTestMode: false };
  if (nodeEnv === "production") {
    throw new Error("RESTORE_LOCAL_S3_FORBIDDEN_IN_PRODUCTION");
  }
  const dataOrigin = parseLoopbackHttpEndpoint(dataEndpoint);
  const ledgerOrigin = parseLoopbackHttpEndpoint(ledgerEndpoint);
  if (!dataOrigin || !ledgerOrigin) {
    throw new Error("RESTORE_LOCAL_S3_REQUIRES_LOOPBACK_HTTP_ENDPOINTS");
  }
  if (dataOrigin === ledgerOrigin) {
    throw new Error("RESTORE_LOCAL_S3_ENDPOINTS_MUST_BE_DISTINCT");
  }
  return { localTestMode: true };
}
