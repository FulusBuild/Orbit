import { createAppPool } from "@orbit/db";
import { env } from "./env.js";

export const appPool = createAppPool(env.APP_DATABASE_URL);
