import assert from "node:assert/strict";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { getOwnerIdentity } from "../functions/_shared/access.js";
import { onRequest as protectPages } from "../functions/_middleware.js";

const issuer = "https://northmark-team.cloudflareaccess.com";
const audience = "northmark-admin-app";
const ownerEmail = "owner@northmarkweb.org";

async function createAccessFixture() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-access-key";
  jwk.use = "sig";
  jwk.alg = "RS256";
  const fetchImpl = async () => Response.json({ keys: [jwk] });

  async function requestToken(claims = {}) {
    return new SignJWT({ email: ownerEmail, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
  }

  const env = {
    CF_ACCESS_TEAM_DOMAIN: issuer,
    CF_ACCESS_AUD: audience,
    NORTHMARK_OWNER_EMAIL: ownerEmail
  };
  return { env, fetchImpl, requestToken, privateKey };
}

function requestWithToken(token) {
  return new Request("https://northmarkweb.org/api/admin/orders", {
    headers: token ? { "Cf-Access-Jwt-Assertion": token } : {}
  });
}

test("admin page middleware fails closed without verified Access configuration", async () => {
  let forwarded = false;
  const response = await protectPages({
    request: new Request("https://northmarkweb.org/admin/orders"),
    env: {},
    next: async () => {
      forwarded = true;
      return new Response("page");
    }
  });

  assert.equal(response.status, 404);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(forwarded, false);
});

test("admin page middleware leaves public pages available", async () => {
  const response = await protectPages({
    request: new Request("https://northmarkweb.org/pricing"),
    env: {},
    next: async () => new Response("page")
  });

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "page");
});

test("owner identity accepts a signed Access JWT with matching issuer, audience, and email", async (t) => {
  const fixture = await createAccessFixture();
  const token = await fixture.requestToken();

  assert.deepEqual(await getOwnerIdentity(requestWithToken(token), fixture.env, {
    fetchImpl: fixture.fetchImpl
  }), { email: ownerEmail });
});

test("owner identity rejects another email, incorrect audience, and missing assertions", async (t) => {
  const fixture = await createAccessFixture();
  const anotherEmailToken = await fixture.requestToken({ email: "other@example.com" });
  const wrongAudienceToken = await new SignJWT({ email: ownerEmail })
    .setProtectedHeader({ alg: "RS256", kid: "test-access-key" })
    .setIssuer(issuer)
    .setAudience("different-app")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(fixture.privateKey);

  assert.equal(await getOwnerIdentity(requestWithToken(anotherEmailToken), fixture.env, {
    fetchImpl: fixture.fetchImpl
  }), null);
  assert.equal(await getOwnerIdentity(requestWithToken(wrongAudienceToken), fixture.env, {
    fetchImpl: fixture.fetchImpl
  }), null);
  assert.equal(await getOwnerIdentity(requestWithToken(null), fixture.env, {
    fetchImpl: fixture.fetchImpl
  }), null);
});
