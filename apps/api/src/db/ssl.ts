import { env } from "../config.js";

const connectionStringSslOptions = [
  "ssl",
  "sslmode",
  "sslrootcert",
  "sslcert",
  "sslkey"
];

export function databaseConnectionOptions(
  connectionString: string,
  sslMode = env.DATABASE_SSL_MODE,
  ca = env.DATABASE_SSL_CA
) {
  const parsedUrl = new URL(connectionString);
  for (const option of connectionStringSslOptions) {
    parsedUrl.searchParams.delete(option);
  }

  return {
    connectionString: parsedUrl.toString(),
    ssl: sslMode === "verify-full"
      ? {
          rejectUnauthorized: true,
          ...(ca ? { ca } : {})
        }
      : false
  };
}
