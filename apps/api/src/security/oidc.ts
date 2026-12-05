import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { z } from "zod";
import { env } from "../config.js";

const discoverySchema = z.object({
  issuer: z.string().url(),
  jwks_uri: z.string().url()
});

export class OidcConfigurationError extends Error {}

export class InvalidAccessTokenError extends Error {}

export class OidcProviderUnavailableError extends Error {}

export type OidcIdentity = JWTPayload & {
  iss: string;
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
};

let remoteJwksPromise: Promise<ReturnType<typeof createRemoteJWKSet>> | undefined;

async function getRemoteJwks(): Promise<ReturnType<typeof createRemoteJWKSet>> {
  if (!env.OIDC_ISSUER_URL) {
    throw new OidcConfigurationError("External OIDC authentication is not configured.");
  }
  if (!remoteJwksPromise) {
    const issuer = env.OIDC_ISSUER_URL.replace(/\/+$/, "");
    remoteJwksPromise = (async () => {
      let response: Response;
      try {
        response = await fetch(`${issuer}/.well-known/openid-configuration`, {
          signal: AbortSignal.timeout(5_000),
          headers: { Accept: "application/json" }
        });
      } catch {
        throw new OidcProviderUnavailableError("The identity provider could not be reached.");
      }
      if (!response.ok) {
        throw new OidcProviderUnavailableError("The identity provider discovery request failed.");
      }
      const body = await response.text();
      if (body.length > 64 * 1024) {
        throw new OidcProviderUnavailableError("The identity provider discovery response is too large.");
      }
      let discoveryJson: unknown;
      try {
        discoveryJson = JSON.parse(body);
      } catch {
        throw new OidcProviderUnavailableError("The identity provider returned invalid discovery data.");
      }
      const discovery = discoverySchema.safeParse(discoveryJson);
      if (!discovery.success || discovery.data.issuer !== env.OIDC_ISSUER_URL) {
        throw new OidcProviderUnavailableError("The identity provider discovery document is invalid.");
      }
      const jwksUrl = new URL(discovery.data.jwks_uri);
      if (env.NODE_ENV === "production" && jwksUrl.protocol !== "https:") {
        throw new OidcProviderUnavailableError("The identity provider signing keys must use HTTPS.");
      }
      return createRemoteJWKSet(jwksUrl, {
        timeoutDuration: 5_000,
        cooldownDuration: 30_000,
        cacheMaxAge: 600_000
      });
    })().catch((error: unknown) => {
      remoteJwksPromise = undefined;
      throw error;
    });
  }
  return remoteJwksPromise;
}

export async function verifyAccessToken(token: string): Promise<OidcIdentity> {
  if (!env.OIDC_ISSUER_URL || !env.OIDC_AUDIENCE) {
    throw new OidcConfigurationError("External OIDC authentication is not configured.");
  }
  const jwks = await getRemoteJwks();
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: env.OIDC_ISSUER_URL,
      audience: env.OIDC_AUDIENCE,
      algorithms: ["RS256", "ES256", "PS256"],
      clockTolerance: 5
    });
    if (
      typeof payload.sub !== "string" ||
      payload.sub.length === 0 ||
      payload.sub.length > 255 ||
      typeof payload.iss !== "string"
    ) {
      throw new InvalidAccessTokenError("The access token has invalid identity claims.");
    }
    return payload as OidcIdentity;
  } catch (error) {
    if (error instanceof InvalidAccessTokenError) throw error;
    const code = error instanceof Error && "code" in error
      ? String(error.code)
      : "";
    if (code.startsWith("ERR_JWKS_")) {
      throw new OidcProviderUnavailableError("Identity provider signing keys are unavailable.");
    }
    throw new InvalidAccessTokenError("The access token is invalid or expired.");
  }
}
