import {
  isAllowedOrigin,
  isTestSecretKey,
  isValidEmail,
  jsonResponse,
  MAX_JSON_BODY_BYTES,
  methodNotAllowed,
  readJsonBody
} from "./http.js";
import { createStripeClient } from "./stripe.js";

const identifiers = {
  package: {
    starter: "STARTER_PRICE_ID",
    business: "BUSINESS_PRICE_ID",
    professional: "PROFESSIONAL_PRICE_ID"
  },
  maintenance: {
    starter: "STARTER_MAINTENANCE_PRICE_ID",
    business: "BUSINESS_MAINTENANCE_PRICE_ID",
    professional: "PROFESSIONAL_MAINTENANCE_PRICE_ID"
  }
};

const expectedPrices = {
  package: {
    starter: { amount: 49900, currency: "usd" },
    business: { amount: 79900, currency: "usd" },
    professional: { amount: 119900, currency: "usd" }
  },
  maintenance: {
    starter: { amount: 7900, currency: "usd", interval: "month" },
    business: { amount: 12900, currency: "usd", interval: "month" },
    professional: { amount: 19900, currency: "usd", interval: "month" }
  }
};

const checkoutRequestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function matchesExpectedCheckoutTotal(kind, identifier, amount, currency) {
  const expected = expectedPrices[kind]?.[identifier];
  return Boolean(
    expected
    && Number.isSafeInteger(amount)
    && amount === expected.amount
    && currency === expected.currency
  );
}

const randomLetters = () => {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
};

export function resolvePriceId(env, kind, identifier) {
  if (!identifiers[kind] || !Object.hasOwn(identifiers[kind], identifier)) return "";
  const key = identifiers[kind]?.[identifier];
  const priceId = key ? env[key] : undefined;
  return typeof priceId === "string" ? priceId.trim() : "";
}

export function validateCheckoutPayload(kind, payload) {
  const identifierKey = kind === "package" ? "package" : "plan";
  const allowedKeys = new Set([identifierKey, "email"]);

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "Request body must be a JSON object." };
  }

  if (Object.keys(payload).some((key) => !allowedKeys.has(key))) {
    return { error: "Request body contains unsupported fields." };
  }

  const identifier = payload[identifierKey];
  if (
    !identifiers[kind]
    || typeof identifier !== "string"
    || !Object.hasOwn(identifiers[kind], identifier)
  ) {
    return { error: kind === "package" ? "Choose a valid website package." : "Choose a valid maintenance plan." };
  }

  let email;
  if (Object.hasOwn(payload, "email")) {
    if (typeof payload.email !== "string") {
      return { error: "Enter a valid email address." };
    }
    email = payload.email.trim();
    if (!isValidEmail(email)) {
      return { error: "Enter a valid email address." };
    }
  }

  return { identifier, email };
}

function logStripeFailure(operation, error) {
  const details = {};
  if (typeof error?.type === "string") details.type = error.type;
  if (typeof error?.code === "string") details.code = error.code;
  console.error(`Stripe ${operation} failed`, details);
}

function validPrice(price, kind, identifier) {
  const expected = expectedPrices[kind]?.[identifier];
  return price
    && expected
    && price.active === true
    && price.livemode === false
    && matchesExpectedCheckoutTotal(kind, identifier, price.unit_amount, price.currency)
    && (expected.interval
      ? price.recurring?.interval === expected.interval && price.recurring.interval_count === 1
      : price.recurring == null);
}

function checkoutTable(kind) {
  return kind === "package" ? "orders" : "subscriptions";
}

async function reserveCheckout(database, kind, requestId, identifier, price) {
  const table = checkoutTable(kind);
  const identifierColumn = kind === "package" ? "package_id" : "plan_id";
  const candidateId = crypto.randomUUID();

  await database.prepare(
    `INSERT OR IGNORE INTO ${table} (
      id, checkout_request_id, ${identifierColumn}, amount_total, currency, status
    ) VALUES (?, ?, ?, ?, ?, 'pending')`
  ).bind(candidateId, requestId, identifier, price.unit_amount, price.currency).run();

  const record = await database.prepare(
    `SELECT id, ${identifierColumn} AS identifier, amount_total, currency, status,
        stripe_checkout_session_id
      FROM ${table} WHERE checkout_request_id = ?`
  ).bind(requestId).first();

  if (
    !record
    || record.identifier !== identifier
    || record.amount_total !== price.unit_amount
    || record.currency !== price.currency
  ) {
    return null;
  }

  return record;
}

export async function handleCheckout(request, env, kind, { stripeFactory = createStripeClient } = {}) {
  if (request.method !== "POST") return methodNotAllowed();

  const requestHost = new URL(request.url).hostname;
  if (requestHost === "staging.northmarkweb.org" || requestHost.endsWith(".northmark-staging.pages.dev")) {
    const requiredPriceNames = [
      "STARTER_PRICE_ID",
      "BUSINESS_PRICE_ID",
      "PROFESSIONAL_PRICE_ID",
      "STARTER_MAINTENANCE_PRICE_ID",
      "BUSINESS_MAINTENANCE_PRICE_ID",
      "PROFESSIONAL_MAINTENANCE_PRICE_ID"
    ];
    console.info("Northmark staging checkout binding diagnostic", {
      siteUrlPresent: typeof env.SITE_URL === "string" && env.SITE_URL.trim().length > 0,
      databasePresent: Boolean(env.NORTHMARK_DB),
      stripeTestKeyPresent: typeof env.STRIPE_SECRET_KEY === "string" && env.STRIPE_SECRET_KEY.trim().length > 0,
      stripeTestKeyHasExpectedPrefix: isTestSecretKey(env.STRIPE_SECRET_KEY),
      priceBindings: Object.fromEntries(requiredPriceNames.map((name) => [
        name,
        typeof env[name] === "string" && env[name].trim().length > 0
      ]))
    });
  }

  if (!env.SITE_URL || !env.NORTHMARK_DB || !isTestSecretKey(env.STRIPE_SECRET_KEY)) {
    return jsonResponse({ error: "Checkout is not configured yet. Please contact Northmark." }, 503);
  }

  let site;
  try {
    site = new URL(env.SITE_URL);
    if (!["http:", "https:"].includes(site.protocol)) throw new Error("Unsupported site URL scheme.");
  } catch {
    return jsonResponse({ error: "Checkout is not configured yet. Please contact Northmark." }, 503);
  }

  if (!isAllowedOrigin(request, env.SITE_URL)) {
    return jsonResponse({ error: "Request origin is not allowed." }, 403);
  }

  const requestId = request.headers.get("idempotency-key");
  if (!requestId || !checkoutRequestIdPattern.test(requestId)) {
    return jsonResponse({ error: "A valid checkout request ID is required." }, 400);
  }

  const parsed = await readJsonBody(request, MAX_JSON_BODY_BYTES);
  if (parsed.error) return jsonResponse({ error: parsed.error }, parsed.status);

  const input = validateCheckoutPayload(kind, parsed.value);
  if (input.error) return jsonResponse({ error: input.error }, 400);

  const priceId = resolvePriceId(env, kind, input.identifier);
  if (!priceId) {
    return jsonResponse({ error: "Checkout is not configured yet. Please contact Northmark." }, 503);
  }

  const stripe = stripeFactory(env.STRIPE_SECRET_KEY.trim());
  let price;
  try {
    price = await stripe.prices.retrieve(priceId);
  } catch (error) {
    logStripeFailure("price lookup", error);
    return jsonResponse({ error: "We couldn't start checkout. Please try again or contact Northmark." }, 502);
  }

  if (!validPrice(price, kind, input.identifier)) {
    return jsonResponse({ error: "Checkout is not configured yet. Please contact Northmark." }, 503);
  }

  const record = await reserveCheckout(
    env.NORTHMARK_DB,
    kind,
    requestId,
    input.identifier,
    price
  );
  if (!record) {
    return jsonResponse({
      error: "This checkout request ID was already used for a different purchase. Start again from pricing."
    }, 409);
  }
  const internalId = record.id;

  const metadata = kind === "package"
    ? {
        northmark_app: "northmark",
        northmark_order_id: internalId,
        northmark_package: input.identifier
      }
    : {
        northmark_app: "northmark",
        northmark_plan: input.identifier,
        northmark_subscription_id: internalId,
        northmark_source: "website"
      };

  const checkoutParameters = {
    mode: kind === "package" ? "payment" : "subscription",
    line_items: [{ price: priceId, quantity: 1 }],
    ...(input.email ? { customer_email: input.email } : {}),
    success_url: new URL("/checkout/success?session_id={CHECKOUT_SESSION_ID}", site).toString(),
    cancel_url: new URL("/pricing?checkout=cancelled", site).toString(),
    client_reference_id: internalId,
    metadata,
    integration_identifier: `northmark_${kind}_${randomLetters()}`
  };

  if (kind === "maintenance") {
    checkoutParameters.subscription_data = { metadata };
  }

  if (record.stripe_checkout_session_id) {
    let existingSession;
    try {
      existingSession = await stripe.checkout.sessions.retrieve(record.stripe_checkout_session_id);
    } catch (error) {
      logStripeFailure("Checkout Session lookup", error);
      return jsonResponse({ error: "We couldn't resume checkout. Please try again or contact Northmark." }, 502);
    }

    const expectedMode = kind === "package" ? "payment" : "subscription";
    const expectedMetadata = kind === "package"
      ? existingSession?.metadata?.northmark_order_id === internalId
        && existingSession?.metadata?.northmark_package === input.identifier
      : existingSession?.metadata?.northmark_subscription_id === internalId
        && existingSession?.metadata?.northmark_plan === input.identifier;
    let existingUrl;
    try {
      const url = new URL(existingSession?.url);
      if (
        existingSession?.id === record.stripe_checkout_session_id
        && existingSession.status === "open"
        && existingSession.mode === expectedMode
        && existingSession.client_reference_id === internalId
        && existingSession.metadata?.northmark_app === "northmark"
        && expectedMetadata
        && url.protocol === "https:"
        && url.hostname === "checkout.stripe.com"
      ) {
        existingUrl = url.href;
      }
    } catch {
      existingUrl = undefined;
    }

    if (!existingUrl) {
      return jsonResponse({
        error: "This checkout attempt is no longer open. Start a new checkout from pricing."
      }, 409);
    }

    return jsonResponse({ url: existingUrl });
  }

  if (!["pending", "checkout_failed"].includes(record.status)) {
    return jsonResponse({
      error: "This checkout attempt can no longer be resumed. Start a new checkout from pricing."
    }, 409);
  }

  let session;
  try {
    session = await stripe.checkout.sessions.create(checkoutParameters, {
      idempotencyKey: `northmark_${kind}_${requestId}`
    });
  } catch (error) {
    logStripeFailure("Checkout Session creation", error);
    const table = checkoutTable(kind);
    await env.NORTHMARK_DB.prepare(
      `UPDATE ${table} SET status = 'checkout_failed', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'`
    ).bind(internalId).run();
    return jsonResponse({ error: "We couldn't start checkout. Please try again or contact Northmark." }, 502);
  }

  if (!session?.id || !session.url) {
    const table = checkoutTable(kind);
    await env.NORTHMARK_DB.prepare(
      `UPDATE ${table} SET status = 'checkout_failed', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'`
    ).bind(internalId).run();
    return jsonResponse({ error: "We couldn't start checkout. Please try again or contact Northmark." }, 502);
  }

  const table = checkoutTable(kind);
  await env.NORTHMARK_DB.prepare(
    `UPDATE ${table} SET stripe_checkout_session_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
  ).bind(session.id, internalId).run();

  return jsonResponse({ url: session.url });
}
