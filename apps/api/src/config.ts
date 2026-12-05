import { config as loadDotEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const rootEnvPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../..", ".env");
loadDotEnv({ path: rootEnvPath });

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_SSL_MODE: z.enum(["disable", "verify-full"]).default("disable"),
  DATABASE_SSL_CA: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  WEB_ORIGIN: z.string().url().default("http://localhost:5173"),
  TRUST_PROXY: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  TRAIL_EDITOR_TOKEN: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().min(32).optional()
  ),
  ROUTING_PROVIDER: z.enum(["disabled", "openrouteservice", "valhalla"]).default("valhalla"),
  ROUTING_API_KEY: z.string().optional(),
  ROUTING_API_BASE_URL: z.string().url().default("https://api.openrouteservice.org"),
  VALHALLA_API_BASE_URL: z.string().url().default("http://localhost:8002"),
  VALHALLA_TILE_URL: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().url().optional()
  ),
  OIDC_ISSUER_URL: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().url().optional()
  ),
  OIDC_AUDIENCE: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().min(1).optional()
  ),
  USER_DATA_ENCRYPTION_KEY: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().optional()
  ),
  GEOCODING_API_BASE_URL: z.string().url().default("https://geocoding-api.open-meteo.com/v1/search"),
  WEATHER_API_BASE_URL: z.string().url().default("https://api.open-meteo.com/v1/forecast")
});

export const env = envSchema.parse(process.env);

if (Boolean(env.OIDC_ISSUER_URL) !== Boolean(env.OIDC_AUDIENCE)) {
  throw new Error("OIDC_ISSUER_URL and OIDC_AUDIENCE must be configured together.");
}

if (env.OIDC_ISSUER_URL && !env.USER_DATA_ENCRYPTION_KEY) {
  throw new Error("USER_DATA_ENCRYPTION_KEY is required when OIDC is enabled.");
}

if (env.USER_DATA_ENCRYPTION_KEY) {
  const encryptionKey = Buffer.from(env.USER_DATA_ENCRYPTION_KEY, "base64");
  if (
    encryptionKey.length !== 32 ||
    encryptionKey.toString("base64") !== env.USER_DATA_ENCRYPTION_KEY
  ) {
    throw new Error("USER_DATA_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  }
}

if (env.NODE_ENV === "production") {
  if (env.DATABASE_SSL_MODE !== "verify-full") {
    throw new Error("DATABASE_SSL_MODE=verify-full is required in production.");
  }
  if (!env.WEB_ORIGIN.startsWith("https://")) {
    throw new Error("WEB_ORIGIN must use HTTPS in production.");
  }
  if (env.OIDC_ISSUER_URL && !env.OIDC_ISSUER_URL.startsWith("https://")) {
    throw new Error("OIDC_ISSUER_URL must use HTTPS in production.");
  }
  if (
    !env.GEOCODING_API_BASE_URL.startsWith("https://") ||
    !env.WEATHER_API_BASE_URL.startsWith("https://") ||
    (env.ROUTING_PROVIDER === "openrouteservice" &&
      !env.ROUTING_API_BASE_URL.startsWith("https://")) ||
    (env.ROUTING_PROVIDER === "valhalla" &&
      !env.VALHALLA_API_BASE_URL.startsWith("https://"))
  ) {
    throw new Error("Weather and routing providers must use HTTPS in production.");
  }
  if (env.VALHALLA_TILE_URL && !env.VALHALLA_TILE_URL.startsWith("https://")) {
    throw new Error("VALHALLA_TILE_URL must use HTTPS in production.");
  }
  if (!env.OIDC_ISSUER_URL || !env.USER_DATA_ENCRYPTION_KEY) {
    throw new Error(
      "OIDC_ISSUER_URL, OIDC_AUDIENCE, and USER_DATA_ENCRYPTION_KEY are required in production."
    );
  }
}

if (env.ROUTING_PROVIDER === "openrouteservice" && !env.ROUTING_API_KEY) {
  throw new Error("ROUTING_API_KEY is required when ROUTING_PROVIDER=openrouteservice.");
}
