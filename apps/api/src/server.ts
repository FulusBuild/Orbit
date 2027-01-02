import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import { fromNodeHeaders } from "better-auth/node";
import { withUser } from "@orbit/db";
import { auth, authPool } from "./auth.js";
import { appPool } from "./database.js";
import { aiDisclosure, env, smtpConfigured } from "./env.js";
import { isAuthEmailDeliveryAction } from "./auth-email-routes.js";
import { registerMemoryRoutes } from "./routes/memories.js";
import { registerImportRoutes } from "./routes/imports.js";
import { registerExportRoutes } from "./routes/exports.js";
import { isTrustedOrigin } from "./origin.js";
import { startQueue, stopQueue } from "./queue.js";

const app = Fastify({
  bodyLimit: env.IMPORT_MAX_FILE_BYTES + 64 * 1024,
  logger: {
    redact: {
      paths: [
        "req.headers.cookie",
        "req.headers.authorization",
        "req.headers.x-orbit-owner-setup-token",
        "res.headers.set-cookie",
      ],
      censor: "[REDACTED]",
    },
  },
});

await app.register(cors, {
  origin: env.WEB_ORIGIN,
  credentials: true,
  methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Idempotency-Key",
    "X-ORBIT-AI-Consent",
    "X-ORBIT-Owner-Setup-Token",
  ],
  maxAge: 600,
});

await app.register(multipart, {
  limits: {
    fileSize: env.IMPORT_MAX_FILE_BYTES,
    files: 1,
    fields: 0,
    parts: 1,
  },
});

app.get("/healthz", async () => ({ status: "ok" }));

// Safe public settings only. Never return provider credentials or endpoint URLs.
app.get("/v1/public-config", async () => {
  const globalState = await appPool.query<{ circuit_open: boolean }>(
    "SELECT circuit_open FROM orbit.ai_global_usage WHERE singleton = true LIMIT 1",
  );
  return {
    authEmailDelivery: {
      available: smtpConfigured,
    },
    aiProcessing: {
      ...aiDisclosure,
      enabled: aiDisclosure.enabled && globalState.rowCount === 1 && globalState.rows[0].circuit_open !== true,
    },
  };
});

app.route({
  method: ["GET", "POST"],
  url: "/api/auth/*",
  async handler(request, reply) {
    // Better Auth's trustedOrigins setting is not a substitute for an
    // explicit origin gate at this Node/Fastify adapter boundary. Every
    // browser mutation to the cookie-authenticated auth API must be same-origin.
    if (request.method === "POST" && !isTrustedOrigin(request.headers.origin, env.WEB_ORIGIN)) {
      return reply.code(403).send({ error: "This request origin is not allowed." });
    }

    const authUrl = new URL(request.url, env.AUTH_BASE_URL);
    if (
      request.method === "POST" &&
      !smtpConfigured &&
      isAuthEmailDeliveryAction(authUrl.pathname, {
        allowOwnerBootstrapSignup: env.ORBIT_DEPLOYMENT_MODE === "owner",
      })
    ) {
      // This guard is deliberately independent of the submitted email address:
      // it keeps account-existence information private while failing clearly.
      return reply.code(503).send({
        code: "AUTH_EMAIL_UNAVAILABLE",
        error: "Email delivery is not configured. Configure SMTP_HOST, SMTP_USER, SMTP_PASSWORD and SMTP_FROM before creating accounts, verifying email addresses or recovering passwords.",
      });
    }

    try {
      const headers = fromNodeHeaders(request.headers);
      const init: RequestInit = { method: request.method, headers };
      if (request.method !== "GET" && request.method !== "HEAD" && request.body !== undefined) {
        init.body = JSON.stringify(request.body);
      }
      const response = await auth.handler(new Request(authUrl, init));
      reply.code(response.status);
      const cookies = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
      response.headers.forEach((value, key) => {
        const normalized = key.toLowerCase();
        if (normalized !== "set-cookie" && normalized !== "content-length" && normalized !== "transfer-encoding") {
          reply.header(key, value);
        }
      });
      if (cookies.length) reply.header("set-cookie", cookies);
      return reply.send(response.body ? await response.text() : null);
    } catch {
      request.log.error("Authentication request failed.");
      return reply.code(500).send({ error: "Authentication request failed." });
    }
  },
});

app.get("/v1/me", async (request, reply) => {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
  if (!session) return reply.code(401).send({ error: "Please sign in to continue." });

  await withUser(appPool, session.user.id, async () => undefined);
  return reply.send({
    user: {
      id: session.user.id,
      name: session.user.name,
      email: session.user.email,
      emailVerified: session.user.emailVerified,
    },
  });
});

await registerMemoryRoutes(app);
await registerImportRoutes(app);
await registerExportRoutes(app);

try {
  await startQueue();
} catch {
  app.log.warn({ code: "QUEUE_UNAVAILABLE" }, "Background queue is not ready. Import jobs remain recoverable in PostgreSQL.");
}

app.setNotFoundHandler((_request, reply) => {
  return reply.code(404).send({ error: "This ORBIT endpoint does not exist." });
});

app.setErrorHandler((error: unknown, request, reply) => {
  request.log.error({ code: "UNHANDLED_API_ERROR" }, "An API request failed.");
  const statusCode =
    typeof error === "object" && error !== null && "statusCode" in error &&
    typeof error.statusCode === "number"
      ? error.statusCode
      : undefined;
  const status = statusCode && statusCode >= 400 && statusCode < 500
    ? statusCode
    : 500;
  return reply.code(status).send({
    error: status === 500 ? "Something went wrong. Please try again." : "The request could not be processed.",
  });
});

const address = await app.listen({ host: env.API_HOST, port: env.API_PORT });
app.log.info({ address }, "ORBIT API started");

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, "ORBIT API shutting down");
  await app.close();
  await stopQueue();
  await Promise.all([appPool.end(), authPool.end()]);
}
process.once("SIGINT", () => void shutdown("SIGINT").then(() => process.exit(0)));
process.once("SIGTERM", () => void shutdown("SIGTERM").then(() => process.exit(0)));
