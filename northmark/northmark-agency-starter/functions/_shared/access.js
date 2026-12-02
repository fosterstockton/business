import { createLocalJWKSet, jwtVerify } from "jose";
import { isValidEmail } from "./http.js";

const jwksCache = new Map();
const jwksCacheMilliseconds = 60 * 60 * 1000;

function normalizedIssuer(teamDomain) {
  if (typeof teamDomain !== "string") return null;
  try {
    const url = new URL(teamDomain.includes("://") ? teamDomain : `https://${teamDomain}`);
    if (
      url.protocol !== "https:"
      || !url.hostname.endsWith(".cloudflareaccess.com")
      || url.pathname !== "/"
      || url.search
      || url.hash
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

async function loadKeySet(issuer, fetchImpl) {
  const cached = fetchImpl === fetch ? jwksCache.get(issuer) : null;
  if (cached && cached.expiresAt > Date.now()) return cached.keySet;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  let response;
  try {
    response = await fetchImpl(`${issuer}/cdn-cgi/access/certs`, {
      headers: { Accept: "application/json" },
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) throw new Error("Access signing keys unavailable.");

  const jwks = await response.json();
  if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
    throw new Error("Access signing keys are invalid.");
  }
  const keySet = createLocalJWKSet(jwks);
  if (fetchImpl === fetch) {
    jwksCache.set(issuer, { keySet, expiresAt: Date.now() + jwksCacheMilliseconds });
  }
  return keySet;
}

export async function getOwnerIdentity(request, env, { fetchImpl = fetch } = {}) {
  const issuer = normalizedIssuer(env.CF_ACCESS_TEAM_DOMAIN);
  const audience = typeof env.CF_ACCESS_AUD === "string" ? env.CF_ACCESS_AUD.trim() : "";
  const ownerEmail = typeof env.NORTHMARK_OWNER_EMAIL === "string"
    ? env.NORTHMARK_OWNER_EMAIL.trim().toLowerCase()
    : "";
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!issuer || !audience || !isValidEmail(ownerEmail) || !token) return null;

  try {
    const keySet = await loadKeySet(issuer, fetchImpl);
    const { payload } = await jwtVerify(token, keySet, {
      issuer,
      audience,
      algorithms: ["RS256"],
      clockTolerance: 5
    });
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (email !== ownerEmail || !isValidEmail(email)) return null;
    return { email };
  } catch {
    return null;
  }
}
