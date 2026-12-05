import pg from "pg";
import { env } from "../config.js";
import { databaseConnectionOptions } from "./ssl.js";

export const pool = new pg.Pool({
  ...databaseConnectionOptions(env.DATABASE_URL),
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000
});
