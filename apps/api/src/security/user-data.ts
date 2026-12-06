import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { env } from "../config.js";

const envelopeSchema = z.object({
  version: z.literal(1),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string()
});

export class UserDataEncryptionError extends Error {}

// The key comes from validated startup configuration and never changes at runtime,
// so it is decoded once instead of on every encrypt/decrypt/hash call (those run
// per plan row and per logbook entry on list endpoints).
let cachedKey: Buffer | null = null;

function encryptionKey(): Buffer {
  if (!env.USER_DATA_ENCRYPTION_KEY) {
    throw new UserDataEncryptionError("User data encryption is not configured.");
  }
  cachedKey ??= Buffer.from(env.USER_DATA_ENCRYPTION_KEY, "base64");
  return cachedKey;
}

export function encryptUserData(value: unknown, purpose: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(`openhike:${purpose}:v1`, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final()
  ]);
  return JSON.stringify({
    version: 1,
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ciphertext: ciphertext.toString("base64url")
  });
}

export function decryptUserData<T>(envelopeText: string, purpose: string): T {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(envelopeText);
  } catch {
    throw new UserDataEncryptionError("Stored user data is not a valid encryption envelope.");
  }
  const parsed = envelopeSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new UserDataEncryptionError("Stored user data has an unsupported encryption envelope.");
  }
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      encryptionKey(),
      Buffer.from(parsed.data.iv, "base64url")
    );
    decipher.setAAD(Buffer.from(`openhike:${purpose}:v1`, "utf8"));
    decipher.setAuthTag(Buffer.from(parsed.data.tag, "base64url"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(parsed.data.ciphertext, "base64url")),
      decipher.final()
    ]).toString("utf8");
    return JSON.parse(plaintext) as T;
  } catch {
    throw new UserDataEncryptionError("Stored user data could not be decrypted.");
  }
}

export function hashUserIdentifier(value: string): string {
  return createHmac("sha256", encryptionKey())
    .update("openhike:user-lookup:v1\0", "utf8")
    .update(value, "utf8")
    .digest("hex");
}
