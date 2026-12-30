import { createAppPool } from "@orbit/db";
import { env } from "./env.js";

export const workerPool = createAppPool(env.WORKER_DATABASE_URL, { max: 5 });
