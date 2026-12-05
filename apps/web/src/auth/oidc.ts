import { UserManager, WebStorageStateStore } from "oidc-client-ts";

const authority = import.meta.env.VITE_OIDC_ISSUER_URL;
const clientId = import.meta.env.VITE_OIDC_CLIENT_ID;
const authorityUrl = authority ? new URL(authority) : null;

if (import.meta.env.PROD && authorityUrl && authorityUrl.protocol !== "https:") {
  throw new Error("VITE_OIDC_ISSUER_URL must use HTTPS in production.");
}

export const oidcConfigured = Boolean(authority && clientId);

export const oidcUserManager = authority && clientId
  ? new UserManager({
      authority,
      client_id: clientId,
      redirect_uri: new URL("/auth/callback", window.location.origin).toString(),
      post_logout_redirect_uri: window.location.origin,
      response_type: "code",
      scope: "openid profile email",
      extraQueryParams: import.meta.env.VITE_OIDC_AUDIENCE
        ? { audience: import.meta.env.VITE_OIDC_AUDIENCE }
        : undefined,
      userStore: new WebStorageStateStore({ store: window.sessionStorage }),
      automaticSilentRenew: false,
      monitorSession: false
    })
  : null;
