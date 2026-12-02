import assert from "node:assert/strict";
import test from "node:test";
import {
  handleCheckout,
  resolvePriceId,
  validateCheckoutPayload
} from "../functions/_shared/checkout.js";
import { handleStripeWebhook, processStripeEvent } from "../functions/_shared/webhook.js";
import { createStripeClient, createStripeCryptoProvider } from "../functions/_shared/stripe.js";

const starterOrderId = "15b7c03a-6b58-4e8d-a3d9-853b23f5c2a8";
const starterSubscriptionId = "81363ea3-2189-4018-a60e-c3d5e5e2e8fa";

function createDatabase() {
  const database = {
    statements: [],
    batches: [],
    checkoutRows: {
      orders: new Map(),
      subscriptions: new Map()
    },
    processedEvents: new Map(),
    emailOutbox: new Map(),
    subscriptionEmails: new Map(),
    invoiceStates: new Map(),
    mutationChanges: true,
    batchError: null,
    prepare(sql) {
      return {
        bind(...values) {
          return {
            sql,
            values,
            run: async () => {
              database.statements.push({ sql, values });
              const insert = sql.match(/INSERT OR IGNORE INTO (orders|subscriptions)/);
              if (insert) {
                const [id, requestId, identifier, amount, currency] = values;
                const rows = database.checkoutRows[insert[1]];
                if (!rows.has(requestId)) {
                  rows.set(requestId, {
                    id,
                    identifier,
                    amount_total: amount,
                    currency,
                    status: "pending",
                    stripe_checkout_session_id: null
                  });
                }
              }

              const update = sql.match(/UPDATE (orders|subscriptions) SET stripe_checkout_session_id = \?/);
              if (update) {
                const [sessionId, id] = values;
                const row = Array.from(database.checkoutRows[update[1]].values()).find((item) => item.id === id);
                if (row) row.stripe_checkout_session_id = sessionId;
              }

              return { success: true };
            },
            first: async () => {
              const checkoutQuery = sql.match(/FROM (orders|subscriptions) WHERE checkout_request_id = \?/);
              if (checkoutQuery) {
                return database.checkoutRows[checkoutQuery[1]].get(values[0]) ?? null;
              }
              if (sql.includes("SELECT processed_at FROM stripe_webhook_events")) {
                return { processed_at: database.processedEvents.get(values[0]) ?? null };
              }
              return null;
            }
          };
        }
      };
    },
    async batch(statements) {
      database.batches.push(statements);
      if (database.batchError) throw database.batchError;
      const eventId = statements[0].values[0];
      if (!database.processedEvents.has(eventId)) database.processedEvents.set(eventId, null);
      const eventWasProcessed = database.processedEvents.get(eventId) != null;
      const hasProcessedMarker = statements.some((statement) => statement.sql.includes("SET processed_at = CURRENT_TIMESTAMP"));
      const eventProcessedNow = hasProcessedMarker && database.mutationChanges && !eventWasProcessed;

      if (!eventWasProcessed && database.mutationChanges) {
        for (const statement of statements.filter((item) => item.sql.includes("INSERT INTO stripe_invoice_states"))) {
          const [invoiceId, subscriptionId, eventCreated, invoiceEventId, status] = statement.values;
          const current = database.invoiceStates.get(invoiceId);
          const statusRank = (value) => value === "paid" ? 3 : value === "requires_action" ? 2 : 1;
          const isNewer = !current
            || eventCreated > current.eventCreated
            || (eventCreated === current.eventCreated && (
              statusRank(status) > statusRank(current.status)
              || (status === current.status && invoiceEventId > current.eventId)
            ));

          if (isNewer) {
            database.invoiceStates.set(invoiceId, {
              subscriptionId,
              eventCreated,
              eventId: invoiceEventId,
              status,
              stateChanged: !current || current.status !== status
            });
          }
        }
      }

      if (eventProcessedNow) {
        database.processedEvents.set(eventId, "2026-01-01 00:00:00");
      }
      if (eventProcessedNow) {
        for (const statement of statements.filter((item) => item.sql.includes("INSERT OR IGNORE INTO email_outbox"))) {
          for (const intent of JSON.parse(statement.values[0])) {
            const recipientEmail = intent.recipient_email
              ?? database.subscriptionEmails.get(intent.stripe_subscription_id)
              ?? null;
            const invoiceState = intent.stripe_invoice_id
              ? database.invoiceStates.get(intent.stripe_invoice_id)
              : null;
            const invoiceStateIsCurrent = !intent.stripe_invoice_id
              || (invoiceState?.eventId === intent.invoice_event_id
                && invoiceState.status === intent.invoice_status
                && invoiceState.stateChanged);
            if (recipientEmail && invoiceStateIsCurrent && !database.emailOutbox.has(intent.notification_key)) {
              database.emailOutbox.set(intent.notification_key, {
                ...intent,
                recipient_email: recipientEmail,
                status: "pending",
                attempt_count: 0
              });
            }
          }
        }
      }
      return statements.map(() => ({ success: true }));
    }
  };
  return database;
}

function createEnvironment(database = createDatabase()) {
  return {
    NORTHMARK_DB: database,
    STRIPE_SECRET_KEY: "rk_test_northmark_unit_test",
    STRIPE_WEBHOOK_SECRET: "whsec_northmark_unit_test",
    STARTER_PRICE_ID: " price_starter_test ",
    BUSINESS_PRICE_ID: "price_business_test",
    PROFESSIONAL_PRICE_ID: "price_professional_test",
    STARTER_MAINTENANCE_PRICE_ID: "price_starter_monthly_test",
    BUSINESS_MAINTENANCE_PRICE_ID: "price_business_monthly_test",
    PROFESSIONAL_MAINTENANCE_PRICE_ID: "price_professional_monthly_test",
    SITE_URL: "https://example.com"
  };
}

function checkoutRequest(body, options = {}) {
  const headers = new Headers(options.headers);
  if (body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  if (options.idempotencyKey !== null && !headers.has("idempotency-key")) {
    headers.set("idempotency-key", options.idempotencyKey ?? "28dd7355-d0b4-41d9-b2d4-8e7ff83b328d");
  }
  if (options.origin !== null && !headers.has("origin")) {
    headers.set("origin", options.origin ?? "https://example.com");
  }

  return new Request("https://northmark.example/api/checkout/package", {
    method: options.method ?? "POST",
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
  });
}

function stripeCheckoutStub(price, session = { id: "cs_test_checkout", url: "https://checkout.stripe.com/c/pay/cs_test_checkout" }) {
  const calls = { priceId: null, parameters: null, options: null, createCount: 0, retrieveCount: 0 };
  const stripe = {
    prices: {
      retrieve: async (priceId) => {
        calls.priceId = priceId;
        return price;
      }
    },
    checkout: {
      sessions: {
        create: async (parameters, options) => {
          calls.createCount++;
          calls.parameters = parameters;
          calls.options = options;
          return session;
        },
        retrieve: async (sessionId) => {
          calls.retrieveCount++;
          return {
            ...session,
            id: sessionId,
            status: session.status ?? "open",
            mode: session.mode ?? calls.parameters?.mode,
            client_reference_id: session.client_reference_id ?? calls.parameters?.client_reference_id,
            metadata: session.metadata ?? calls.parameters?.metadata
          };
        }
      }
    }
  };
  return { calls, stripe };
}

function webhookEvent(type, object, id = `evt_${type.replaceAll(".", "_")}`) {
  return {
    id,
    type,
    livemode: false,
    created: 1_800_000_000,
    data: { object }
  };
}

test("validates package and maintenance identifiers and rejects client Price IDs", () => {
  assert.deepEqual(validateCheckoutPayload("package", { package: "starter" }), { identifier: "starter", email: undefined });
  assert.deepEqual(validateCheckoutPayload("maintenance", { plan: "business", email: "  owner@example.com " }), {
    identifier: "business",
    email: "owner@example.com"
  });
  assert.match(validateCheckoutPayload("package", { package: "price_arbitrary" }).error, /valid website package/);
  assert.match(validateCheckoutPayload("package", { package: "toString" }).error, /valid website package/);
  assert.match(validateCheckoutPayload("maintenance", { plan: "starter", priceId: "price_arbitrary" }).error, /unsupported fields/);
  assert.match(validateCheckoutPayload("package", { package: "starter", email: "not-an-email" }).error, /valid email/);
});

test("resolves only server-configured Price IDs and trims their whitespace", () => {
  const env = createEnvironment();
  assert.equal(resolvePriceId(env, "package", "starter"), "price_starter_test");
  assert.equal(resolvePriceId(env, "maintenance", "professional"), "price_professional_monthly_test");
  assert.equal(resolvePriceId(env, "package", "price_client_supplied"), "");
});

test("creates a one-time Checkout Session from the server-side package mapping", async () => {
  const database = createDatabase();
  const env = createEnvironment(database);
  const { calls, stripe } = stripeCheckoutStub({
    id: "price_starter_test",
    active: true,
    livemode: false,
    unit_amount: 49900,
    currency: "usd",
    recurring: null
  });

  const response = await handleCheckout(
    checkoutRequest({ package: "starter" }),
    env,
    "package",
    { stripeFactory: () => stripe }
  );
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(result, { url: "https://checkout.stripe.com/c/pay/cs_test_checkout" });
  assert.equal(calls.priceId, "price_starter_test");
  assert.deepEqual(calls.parameters.line_items, [{ price: "price_starter_test", quantity: 1 }]);
  assert.equal(calls.parameters.mode, "payment");
  assert.equal(calls.parameters.metadata.northmark_package, "starter");
  assert.equal(calls.options.idempotencyKey, "northmark_package_28dd7355-d0b4-41d9-b2d4-8e7ff83b328d");
  assert.match(calls.parameters.integration_identifier, /^northmark_package_[A-Za-z]{8}$/);
  assert.equal(calls.parameters.success_url, "https://example.com/checkout/success?session_id={CHECKOUT_SESSION_ID}");
  assert.equal(calls.parameters.cancel_url, "https://example.com/pricing?checkout=cancelled");
  assert.equal(database.statements.length, 2);
  assert.match(database.statements[0].sql, /INSERT OR IGNORE INTO orders/);
  assert.match(database.statements[1].sql, /stripe_checkout_session_id = \?/);
});

test("creates a monthly maintenance subscription Checkout Session", async () => {
  const env = createEnvironment();
  const { calls, stripe } = stripeCheckoutStub({
    id: "price_business_monthly_test",
    active: true,
    livemode: false,
    unit_amount: 12900,
    currency: "usd",
    recurring: { interval: "month", interval_count: 1 }
  });

  const response = await handleCheckout(
    checkoutRequest({ plan: "business", email: "owner@example.com" }),
    env,
    "maintenance",
    { stripeFactory: () => stripe }
  );

  assert.equal(response.status, 200);
  assert.equal(calls.parameters.mode, "subscription");
  assert.deepEqual(calls.parameters.line_items, [{ price: "price_business_monthly_test", quantity: 1 }]);
  assert.equal(calls.parameters.customer_email, "owner@example.com");
  assert.equal(calls.parameters.subscription_data.metadata.northmark_plan, "business");
  assert.match(env.NORTHMARK_DB.statements[0].sql, /INSERT OR IGNORE INTO subscriptions/);
});

test("reuses the Checkout Session for a repeated checkout request ID", async () => {
  const database = createDatabase();
  const env = createEnvironment(database);
  const { calls, stripe } = stripeCheckoutStub({
    id: "price_starter_test",
    active: true,
    livemode: false,
    unit_amount: 49900,
    currency: "usd",
    recurring: null
  });
  const options = { idempotencyKey: "2b2641d9-52a0-4b2c-a1ed-53e808c43ef2" };

  const first = await handleCheckout(checkoutRequest({ package: "starter" }, options), env, "package", {
    stripeFactory: () => stripe
  });
  const second = await handleCheckout(checkoutRequest({ package: "starter" }, options), env, "package", {
    stripeFactory: () => stripe
  });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { url: "https://checkout.stripe.com/c/pay/cs_test_checkout" });
  assert.equal(calls.createCount, 1);
  assert.equal(calls.retrieveCount, 1);
  assert.equal(database.checkoutRows.orders.size, 1);
});

test("rejects reusing a checkout request ID for a different plan", async () => {
  const database = createDatabase();
  const env = createEnvironment(database);
  let createCount = 0;
  const stripe = {
    prices: {
      retrieve: async (id) => ({
        id,
        active: true,
        livemode: false,
        unit_amount: id === "price_starter_test" ? 49900 : 79900,
        currency: "usd",
        recurring: null
      })
    },
    checkout: {
      sessions: {
        create: async () => {
          createCount++;
          return { id: "cs_test_checkout", url: "https://checkout.stripe.com/c/pay/cs_test_checkout" };
        },
        retrieve: async () => {
          assert.fail("A mismatched checkout request ID must not resume a Session.");
        }
      }
    }
  };
  const options = { idempotencyKey: "2b2641d9-52a0-4b2c-a1ed-53e808c43ef2" };

  const first = await handleCheckout(checkoutRequest({ package: "starter" }, options), env, "package", {
    stripeFactory: () => stripe
  });
  const second = await handleCheckout(checkoutRequest({ package: "business" }, options), env, "package", {
    stripeFactory: () => stripe
  });

  assert.equal(first.status, 200);
  assert.equal(second.status, 409);
  assert.equal(createCount, 1);
  assert.equal(database.checkoutRows.orders.size, 1);
});

test("rejects Prices whose amount, currency, or billing interval differs from the plan", async () => {
  const invalidPrices = [
    {
      kind: "package",
      identifier: "starter",
      price: { active: true, livemode: false, unit_amount: 79900, currency: "usd", recurring: null }
    },
    {
      kind: "package",
      identifier: "starter",
      price: { active: true, livemode: false, unit_amount: 49900, currency: "eur", recurring: null }
    },
    {
      kind: "maintenance",
      identifier: "starter",
      price: {
        active: true,
        livemode: false,
        unit_amount: 7900,
        currency: "usd",
        recurring: { interval: "year", interval_count: 1 }
      }
    },
    {
      kind: "maintenance",
      identifier: "starter",
      price: {
        active: true,
        livemode: false,
        unit_amount: 7900,
        currency: "usd",
        recurring: { interval: "month", interval_count: 12 }
      }
    }
  ];

  for (const { kind, identifier, price } of invalidPrices) {
    const database = createDatabase();
    const env = createEnvironment(database);
    const { calls, stripe } = stripeCheckoutStub({ id: "price_misconfigured_test", ...price });
    const body = kind === "package" ? { package: identifier } : { plan: identifier };

    const response = await handleCheckout(checkoutRequest(body), env, kind, {
      stripeFactory: () => stripe
    });

    assert.equal(response.status, 503);
    assert.equal(calls.createCount, 0);
    assert.equal(database.statements.length, 0);
  }
});

test("rejects invalid methods, content types, origins, oversized bodies, and missing configuration", async () => {
  const env = createEnvironment();
  const unusedStripe = () => {
    assert.fail("Stripe must not be called for invalid requests.");
  };
  const options = { stripeFactory: unusedStripe };

  assert.equal((await handleCheckout(checkoutRequest(undefined, { method: "GET" }), env, "package", options)).status, 405);
  assert.equal((await handleCheckout(
    checkoutRequest({ package: "starter" }, { headers: { "content-type": "text/plain" } }),
    env,
    "package",
    options
  )).status, 415);
  assert.equal((await handleCheckout(
    checkoutRequest({ package: "starter" }, { origin: "https://attacker.example" }),
    env,
    "package",
    options
  )).status, 403);
  assert.equal((await handleCheckout(
    checkoutRequest({ package: "starter", extra: "x".repeat(17 * 1024) }),
    env,
    "package",
    options
  )).status, 413);
  assert.equal((await handleCheckout(
    checkoutRequest({ package: "starter" }),
    { ...env, STRIPE_SECRET_KEY: "" },
    "package",
    options
  )).status, 503);
  assert.equal((await handleCheckout(
    checkoutRequest({ package: "starter" }, { idempotencyKey: null }),
    env,
    "package",
    options
  )).status, 400);
  assert.equal((await handleCheckout(
    checkoutRequest({ package: "starter" }, { idempotencyKey: "not-a-uuid" }),
    env,
    "package",
    options
  )).status, 400);
});

test("rejects a webhook with an invalid signature before touching D1", async () => {
  const database = createDatabase();
  const env = createEnvironment(database);
  const request = new Request("https://northmark.example/api/webhooks/stripe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": "t=0,v1=invalid"
    },
    body: JSON.stringify({ id: "evt_invalid" })
  });
  const stripe = {
    webhooks: {
      constructEventAsync: async () => {
        throw new Error("signature mismatch");
      }
    }
  };

  const response = await handleStripeWebhook(request, env, { stripeFactory: () => stripe });
  assert.equal(response.status, 400);
  assert.equal(database.batches.length, 0);
});

test("verifies a valid test-mode webhook signature and processes the event", async () => {
  const database = createDatabase();
  const env = createEnvironment(database);
  const event = webhookEvent("checkout.session.completed", {
    id: "cs_test_signed",
    mode: "payment",
    payment_status: "paid",
    amount_total: 49900,
    currency: "usd",
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  }, "evt_signed_test");
  const payload = JSON.stringify(event);
  const signer = createStripeClient(env.STRIPE_SECRET_KEY);
  const signature = await signer.webhooks.generateTestHeaderStringAsync({
    payload,
    secret: env.STRIPE_WEBHOOK_SECRET,
    cryptoProvider: createStripeCryptoProvider()
  });
  const request = new Request("https://northmark.example/api/webhooks/stripe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": signature
    },
    body: payload
  });

  const response = await handleStripeWebhook(request, env);
  assert.equal(response.status, 200);
  assert.equal(database.batches.length, 1);
  assert.match(database.batches[0][1].sql, /UPDATE orders/);
});

test("records a paid one-time session idempotently using the D1 event guard", async () => {
  const database = createDatabase();
  const event = webhookEvent("checkout.session.completed", {
    id: "cs_test_paid",
    mode: "payment",
    payment_status: "paid",
    amount_total: 49900,
    currency: "usd",
    payment_intent: "pi_test_paid",
    customer: "cus_test_customer",
    customer_details: {
      name: "  Jordan Doe ",
      email: " jordan@example.com "
    },
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  });

  await processStripeEvent(database, event);
  await processStripeEvent(database, event);

  assert.equal(database.batches.length, 2);
  for (const batch of database.batches) {
    assert.match(batch[0].sql, /INSERT OR IGNORE INTO stripe_webhook_events/);
    assert.match(batch[1].sql, /UPDATE orders/);
    assert.match(batch[1].sql, /status = CASE WHEN status = 'paid' THEN status ELSE \? END/);
    assert.equal(batch[1].values[3], "paid");
    assert.equal(batch[1].values[4], 49900);
    assert.equal(batch[1].values[5], "usd");
    assert.equal(batch[1].values[6], "Jordan Doe");
    assert.equal(batch[1].values[7], "jordan@example.com");
    assert.match(batch[1].sql, /customer_name = COALESCE\(customer_name, \?\)/);
    assert.match(batch[1].sql, /customer_email = COALESCE\(customer_email, \?\)/);
    assert.match(batch[1].sql, /AND amount_total = \? AND currency = \?/);
    assert.match(batch[1].sql, /processed_at IS NULL/);
    const processedMarker = batch.find((statement) => statement.sql.includes("SET processed_at = CURRENT_TIMESTAMP"));
    assert.match(processedMarker.sql, /changes\(\) > 0/);
    assert.match(processedMarker.sql, /processed_at = CURRENT_TIMESTAMP/);
  }
});

test("enqueues customer and owner notices for a paid package order", async () => {
  const database = createDatabase();
  const event = webhookEvent("checkout.session.completed", {
    id: "cs_test_package_email",
    mode: "payment",
    payment_status: "paid",
    amount_total: 49900,
    currency: "usd",
    payment_intent: "pi_test_package_email",
    customer_details: {
      name: "Jordan Doe",
      email: "jordan@example.com"
    },
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  }, "evt_package_email");

  assert.equal(await processStripeEvent(database, event, {
    ownerEmail: "owner@northmarkweb.org"
  }), true);
  const processedMarkerIndex = database.batches[0].findIndex((statement) =>
    statement.sql.includes("SET processed_at = CURRENT_TIMESTAMP")
  );
  const outboxInsertIndex = database.batches[0].findIndex((statement) =>
    statement.sql.includes("INSERT OR IGNORE INTO email_outbox")
  );
  assert.ok(processedMarkerIndex >= 0 && outboxInsertIndex > processedMarkerIndex);
  assert.match(database.batches[0][outboxInsertIndex].sql, /webhook_event\.processed_at IS NOT NULL/);
  assert.match(database.batches[0][outboxInsertIndex].sql, /paid_order\.status = 'paid'/);
  assert.deepEqual(Array.from(database.emailOutbox.values(), (intent) => [
    intent.notification_key,
    intent.recipient_email,
    intent.email_type,
    intent.template_id
  ]), [
    [
      `order:${starterOrderId}:paid:customer`,
      "jordan@example.com",
      "package_paid_customer",
      "package_payment_confirmation"
    ],
    [
      `order:${starterOrderId}:paid:owner`,
      "owner@northmarkweb.org",
      "package_paid_owner",
      "new_order_notification"
    ]
  ]);
  assert.equal(JSON.parse(database.emailOutbox.get(`order:${starterOrderId}:paid:customer`).template_data).amountTotal, 49900);
});

test("does not enqueue duplicate intents when Stripe redelivers the same event", async () => {
  const database = createDatabase();
  const event = webhookEvent("checkout.session.completed", {
    id: "cs_test_package_duplicate",
    mode: "payment",
    payment_status: "paid",
    amount_total: 49900,
    currency: "usd",
    customer_details: { email: "jordan@example.com" },
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  }, "evt_package_duplicate");

  await processStripeEvent(database, event, { ownerEmail: "owner@northmarkweb.org" });
  await processStripeEvent(database, event, { ownerEmail: "owner@northmarkweb.org" });

  assert.equal(database.emailOutbox.size, 2);
});

test("deduplicates package notification intents across different Stripe events", async () => {
  const database = createDatabase();
  const session = {
    id: "cs_test_package_multi_event",
    mode: "payment",
    payment_status: "paid",
    amount_total: 49900,
    currency: "usd",
    customer_details: { email: "jordan@example.com" },
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  };

  await processStripeEvent(database, webhookEvent("checkout.session.completed", session, "evt_package_completed"), {
    ownerEmail: "owner@northmarkweb.org"
  });
  await processStripeEvent(database, webhookEvent("checkout.session.async_payment_succeeded", session, "evt_package_async_paid"), {
    ownerEmail: "owner@northmarkweb.org"
  });

  assert.equal(database.emailOutbox.size, 2);
  assert.deepEqual(Array.from(database.emailOutbox.keys()), [
    `order:${starterOrderId}:paid:customer`,
    `order:${starterOrderId}:paid:owner`
  ]);
});

test("enqueues one maintenance receipt for a paid invoice using the stored subscription email", async () => {
  const database = createDatabase();
  database.subscriptionEmails.set("sub_test_maintenance_email", "subscriber@example.com");
  const event = webhookEvent("invoice.paid", {
    id: "in_test_maintenance_paid",
    created: 1_800_000_010,
    amount_paid: 7900,
    currency: "usd",
    parent: { subscription_details: { subscription: "sub_test_maintenance_email" } }
  }, "evt_maintenance_invoice_paid");

  assert.equal(await processStripeEvent(database, event), true);
  assert.deepEqual(Array.from(database.emailOutbox.values(), (intent) => [
    intent.notification_key,
    intent.recipient_email,
    intent.email_type,
    intent.template_id
  ]), [[
    "invoice:in_test_maintenance_paid:paid:customer",
    "subscriber@example.com",
    "maintenance_payment_receipt",
    "maintenance_payment_receipt"
  ]]);

  await processStripeEvent(database, webhookEvent("invoice.payment_succeeded", {
    id: "in_test_maintenance_paid",
    created: 1_800_000_010,
    amount_paid: 7900,
    currency: "usd",
    parent: { subscription_details: { subscription: "sub_test_maintenance_email" } }
  }, "evt_maintenance_invoice_succeeded"));
  assert.equal(database.emailOutbox.size, 1);
});

test("enqueues a maintenance payment-failure notice once per invoice", async () => {
  const database = createDatabase();
  database.subscriptionEmails.set("sub_test_maintenance_failed", "subscriber@example.com");
  const invoice = {
    id: "in_test_maintenance_failed",
    created: 1_800_000_020,
    amount_due: 7900,
    currency: "usd",
    parent: { subscription_details: { subscription: "sub_test_maintenance_failed" } }
  };

  await processStripeEvent(database, webhookEvent("invoice.payment_failed", invoice, "evt_maintenance_failed"), {});
  await processStripeEvent(database, webhookEvent("invoice.payment_action_required", invoice, "evt_maintenance_action_required"), {});

  assert.deepEqual(Array.from(database.emailOutbox.values(), (intent) => [
    intent.notification_key,
    intent.email_type,
    intent.recipient_email
  ]), [
    [
      "invoice:in_test_maintenance_failed:payment_failed:customer",
      "maintenance_payment_failed",
      "subscriber@example.com"
    ],
    [
      "invoice:in_test_maintenance_failed:action_required:customer",
      "maintenance_payment_action_required",
      "subscriber@example.com"
    ]
  ]);
});

test("handles missing customer email without blocking successful payment processing", async () => {
  const database = createDatabase();
  const event = webhookEvent("checkout.session.completed", {
    id: "cs_test_missing_customer_email",
    mode: "payment",
    payment_status: "paid",
    amount_total: 49900,
    currency: "usd",
    customer_details: {},
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  }, "evt_missing_customer_email");

  assert.equal(await processStripeEvent(database, event, {
    ownerEmail: "owner@northmarkweb.org"
  }), true);
  assert.equal(database.emailOutbox.size, 1);
  assert.equal(database.emailOutbox.has(`order:${starterOrderId}:paid:customer`), false);
  assert.equal(database.emailOutbox.get(`order:${starterOrderId}:paid:owner`).recipient_email, "owner@northmarkweb.org");

  const invoiceDatabase = createDatabase();
  const invoiceEvent = webhookEvent("invoice.paid", {
    id: "in_test_no_customer_email",
    created: 1_800_000_030,
    parent: { subscription_details: { subscription: "sub_test_no_customer_email" } }
  }, "evt_invoice_no_customer_email");

  assert.equal(await processStripeEvent(invoiceDatabase, invoiceEvent), true);
  assert.equal(invoiceDatabase.emailOutbox.size, 0);
});

test("stores paid customer details when the Checkout Session omits the name", async () => {
  const database = createDatabase();
  await processStripeEvent(database, webhookEvent("checkout.session.completed", {
    id: "cs_test_missing_name",
    mode: "payment",
    payment_status: "paid",
    amount_total: 49900,
    currency: "usd",
    customer_details: { email: "customer@example.com" },
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  }));

  const mutation = database.batches[0][1];
  assert.equal(mutation.values[6], null);
  assert.equal(mutation.values[7], "customer@example.com");
});

test("stores paid customer details when the Checkout Session omits the email", async () => {
  const database = createDatabase();
  await processStripeEvent(database, webhookEvent("checkout.session.completed", {
    id: "cs_test_missing_email",
    mode: "payment",
    payment_status: "paid",
    amount_total: 49900,
    currency: "usd",
    customer_details: { name: "Jordan Doe" },
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  }));

  const mutation = database.batches[0][1];
  assert.equal(mutation.values[6], "Jordan Doe");
  assert.equal(mutation.values[7], null);
});

test("rejects paid package sessions whose amount or currency differs from the configured price", async () => {
  for (const [amount_total, currency] of [
    [49899, "usd"],
    [49900, "eur"]
  ]) {
    const database = createDatabase();
    const processed = await processStripeEvent(database, webhookEvent("checkout.session.completed", {
      id: `cs_test_mismatch_${amount_total}_${currency}`,
      mode: "payment",
      payment_status: "paid",
      amount_total,
      currency,
      metadata: {
        northmark_app: "northmark",
        northmark_order_id: starterOrderId,
        northmark_package: "starter"
      }
    }));

    assert.equal(processed, false);
    assert.equal(database.batches[0].length, 1);
    assert.equal(database.processedEvents.get(database.batches[0][0].values[0]), null);
  }
});

test("rejects paid maintenance sessions whose amount or currency differs from the configured price", async () => {
  for (const [amount_total, currency] of [
    [7899, "usd"],
    [7900, "eur"]
  ]) {
    const database = createDatabase();
    const processed = await processStripeEvent(database, webhookEvent("checkout.session.completed", {
      id: `cs_test_maintenance_mismatch_${amount_total}_${currency}`,
      mode: "subscription",
      payment_status: "paid",
      amount_total,
      currency,
      subscription: "sub_test_mismatch",
      metadata: {
        northmark_app: "northmark",
        northmark_plan: "starter",
        northmark_subscription_id: starterSubscriptionId
      }
    }));

    assert.equal(processed, false);
    assert.equal(database.batches[0].length, 1);
    assert.equal(database.processedEvents.get(database.batches[0][0].values[0]), null);
  }
});

test("leaves unpaid completed package sessions awaiting payment", async () => {
  const database = createDatabase();
  const processed = await processStripeEvent(database, webhookEvent("checkout.session.completed", {
    id: "cs_test_unpaid",
    mode: "payment",
    payment_status: "unpaid",
    amount_total: 49900,
    currency: "usd",
    customer_details: { name: "Not Yet Paid", email: "pending@example.com" },
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  }));

  const mutation = database.batches[0][1];
  assert.equal(processed, true);
  assert.match(mutation.sql, /status = CASE WHEN status = 'pending' THEN 'awaiting_payment' ELSE status END/);
  assert.doesNotMatch(mutation.sql, /customer_name =/);
  assert.doesNotMatch(mutation.sql, /amount_total = \?/);
});

test("marks an asynchronously paid package session paid after validating its total", async () => {
  const database = createDatabase();
  const processed = await processStripeEvent(database, webhookEvent("checkout.session.async_payment_succeeded", {
    id: "cs_test_async_paid",
    mode: "payment",
    payment_status: "paid",
    amount_total: 49900,
    currency: "usd",
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  }));

  assert.equal(processed, true);
  assert.equal(database.batches[0][1].values[3], "paid");
});

test("records a paid maintenance Checkout Session as an active subscription", async () => {
  const database = createDatabase();
  const event = webhookEvent("checkout.session.completed", {
    id: "cs_test_maintenance_paid",
    mode: "subscription",
    payment_status: "paid",
    amount_total: 7900,
    currency: "usd",
    subscription: "sub_test_maintenance_paid",
    customer: "cus_test_maintenance_paid",
    customer_details: {
      name: "Jordan Doe",
      email: "jordan@example.com"
    },
    metadata: {
      northmark_app: "northmark",
      northmark_plan: "starter",
      northmark_subscription_id: starterSubscriptionId
    }
  });

  assert.equal(await processStripeEvent(database, event), true);
  const mutation = database.batches[0][1];
  assert.match(mutation.sql, /INSERT INTO subscriptions/);
  assert.match(mutation.sql, /stripe_subscription_id = COALESCE\(excluded\.stripe_subscription_id, subscriptions\.stripe_subscription_id\)/);
  assert.equal(mutation.values[2], "cus_test_maintenance_paid");
  assert.equal(mutation.values[3], "sub_test_maintenance_paid");
  assert.equal(mutation.values[8], "active");
  assert.equal(mutation.values[12], event.created);
  assert.equal(mutation.values[13], "Jordan Doe");
  assert.equal(mutation.values[14], "jordan@example.com");
  assert.equal(mutation.values[15], event.created);
  assert.match(mutation.sql, /customer_email = CASE/);
  assert.match(mutation.sql, /excluded\.customer_contact_event_created >= subscriptions\.customer_contact_event_created/);
  assert.match(mutation.sql, /THEN COALESCE\(excluded\.customer_email, subscriptions\.customer_email\)/);
});

test("keeps an unpaid maintenance Checkout Session incomplete until async success", async () => {
  const database = createDatabase();
  const event = webhookEvent("checkout.session.completed", {
    id: "cs_test_maintenance_unpaid",
    mode: "subscription",
    payment_status: "unpaid",
    amount_total: 7900,
    currency: "usd",
    subscription: "sub_test_maintenance_unpaid",
    metadata: {
      northmark_app: "northmark",
      northmark_plan: "starter",
      northmark_subscription_id: starterSubscriptionId
    }
  });

  assert.equal(await processStripeEvent(database, event), true);
  assert.equal(database.batches[0][1].values[8], "incomplete");
});

test("marks async maintenance payment success active and failure incomplete_expired", async () => {
  for (const [type, status, paymentStatus] of [
    ["checkout.session.async_payment_succeeded", "active", "paid"],
    ["checkout.session.async_payment_failed", "incomplete_expired", "unpaid"]
  ]) {
    const database = createDatabase();
    const event = webhookEvent(type, {
      id: `cs_test_maintenance_${status}`,
      mode: "subscription",
      payment_status: paymentStatus,
      amount_total: 7900,
      currency: "usd",
      subscription: `sub_test_maintenance_${status}`,
      customer: "cus_test_maintenance",
      metadata: {
        northmark_app: "northmark",
        northmark_plan: "starter",
        northmark_subscription_id: starterSubscriptionId
      }
    });

    assert.equal(await processStripeEvent(database, event), true);
    const mutation = database.batches[0][1];
    if (type.endsWith("succeeded")) {
      assert.match(mutation.sql, /INSERT INTO subscriptions/);
      assert.equal(mutation.values[8], status);
    } else {
      assert.match(mutation.sql, /UPDATE subscriptions/);
      assert.equal(mutation.values[5], status);
      assert.equal(mutation.values[8], starterSubscriptionId);
      assert.equal(mutation.values[9], `cs_test_maintenance_${status}`);
    }
  }
});

test("marks an expired maintenance Checkout Session without changing website orders", async () => {
  const database = createDatabase();
  const event = webhookEvent("checkout.session.expired", {
    id: "cs_test_maintenance_expired",
    mode: "subscription",
    subscription: null,
    metadata: {
      northmark_app: "northmark",
      northmark_plan: "starter",
      northmark_subscription_id: starterSubscriptionId
    }
  });

  assert.equal(await processStripeEvent(database, event), true);
  const mutation = database.batches[0][1];
  assert.match(mutation.sql, /UPDATE subscriptions/);
  assert.equal(mutation.values[5], "expired");
  assert.equal(mutation.values[8], starterSubscriptionId);
  assert.equal(mutation.values[9], "cs_test_maintenance_expired");
});

test("leaves unmatched recognized webhook events unprocessed for Stripe retry", async () => {
  const database = createDatabase();
  database.mutationChanges = false;
  const env = createEnvironment(database);
  const event = webhookEvent("checkout.session.completed", {
    id: "cs_test_unmatched",
    mode: "payment",
    payment_status: "paid",
    amount_total: 49900,
    currency: "usd",
    metadata: {
      northmark_app: "northmark",
      northmark_order_id: starterOrderId,
      northmark_package: "starter"
    }
  }, "evt_unmatched_order");
  const request = new Request("https://northmark.example/api/webhooks/stripe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": "t=0,v1=valid"
    },
    body: JSON.stringify(event)
  });
  const stripe = { webhooks: { constructEventAsync: async () => event } };

  const response = await handleStripeWebhook(request, env, { stripeFactory: () => stripe });

  assert.equal(response.status, 500);
  assert.equal(database.processedEvents.get(event.id), null);
  assert.match(database.batches[0].at(-1).sql, /changes\(\) > 0/);
});

test("does not mark recognized events with missing metadata as processed", async () => {
  const database = createDatabase();
  const event = webhookEvent("checkout.session.completed", {
    id: "cs_test_missing_metadata",
    mode: "payment",
    payment_status: "paid",
    metadata: {}
  }, "evt_missing_metadata");

  const processed = await processStripeEvent(database, event);

  assert.equal(processed, false);
  assert.equal(database.batches[0].length, 1);
  assert.equal(database.processedEvents.get(event.id), null);
});

test("acknowledges unsupported event types without storing them as processed", async () => {
  const database = createDatabase();
  const env = createEnvironment(database);
  const event = webhookEvent("product.created", { id: "prod_unrelated" }, "evt_unrelated");
  const request = new Request("https://northmark.example/api/webhooks/stripe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": "t=0,v1=valid"
    },
    body: JSON.stringify(event)
  });
  const stripe = { webhooks: { constructEventAsync: async () => event } };

  const response = await handleStripeWebhook(request, env, { stripeFactory: () => stripe });

  assert.equal(response.status, 200);
  assert.equal(database.batches.length, 0);
});

test("marks asynchronous payment failures and expired sessions accurately", async () => {
  for (const [type, status] of [
    ["checkout.session.async_payment_failed", "failed"],
    ["checkout.session.expired", "expired"]
  ]) {
    const database = createDatabase();
    await processStripeEvent(database, webhookEvent(type, {
      id: `cs_test_${status}`,
      mode: "payment",
      metadata: {
        northmark_app: "northmark",
        northmark_order_id: starterOrderId,
        northmark_package: "starter"
      }
    }));

    assert.equal(database.batches[0][1].values.includes(status), true);
    assert.match(database.batches[0][1].sql, /status IN \('pending', 'awaiting_payment', 'failed', 'expired'\)/);
  }
});

test("upserts subscription lifecycle and invoice payment events by Stripe IDs", async () => {
  const subscription = {
    id: "sub_test_123",
    customer: "cus_test_customer",
    status: "active",
    items: {
      data: [{
        price: { unit_amount: 12900, currency: "usd" },
        current_period_start: 1_799_999_000,
        current_period_end: 1_802_591_000
      }]
    },
    metadata: {
      northmark_app: "northmark",
      northmark_plan: "business",
      northmark_subscription_id: starterSubscriptionId
    }
  };

  for (const [type, status] of [
    ["customer.subscription.created", "active"],
    ["customer.subscription.updated", "past_due"],
    ["customer.subscription.deleted", "canceled"]
  ]) {
    const database = createDatabase();
    await processStripeEvent(database, webhookEvent(type, { ...subscription, status }));
    const statement = database.batches[0][1];
    assert.match(statement.sql, /INSERT INTO subscriptions/);
    assert.match(statement.sql, /ON CONFLICT DO UPDATE/);
    assert.match(statement.sql, /excluded\.last_subscription_event_created >= subscriptions\.last_subscription_event_created/);
    assert.equal(statement.values[3], "sub_test_123");
    assert.equal(statement.values[8], status);
    assert.equal(statement.values[10], 1_799_999_000);
    assert.equal(statement.values[11], 1_802_591_000);
    assert.equal(statement.values[12], 1_800_000_000);
  }

  const invoiceDb = createDatabase();
  await processStripeEvent(invoiceDb, webhookEvent("invoice.payment_failed", {
    id: "in_test_failed",
    created: 1_799_999_999,
    parent: { subscription_details: { subscription: "sub_test_123" } }
  }));
  const invoiceMutation = invoiceDb.batches[0].find((statement) => statement.sql.includes("UPDATE subscriptions"));
  assert.ok(invoiceMutation);
  assert.deepEqual(invoiceMutation.values.slice(0, 4), [
    1_799_999_999,
    1_799_999_999,
    1_800_000_000,
    "in_test_failed",
  ]);
  assert.equal(invoiceMutation.values[7], "payment_failed");
  assert.equal(invoiceMutation.values[11], 1_799_999_999);
  assert.equal(invoiceMutation.values[17], "past_due");
  assert.deepEqual(invoiceMutation.values.slice(23, 24), [
    "sub_test_123"
  ]);
});

test("successful recurring invoice payments restore eligible subscriptions to active", async () => {
  const database = createDatabase();
  await processStripeEvent(database, webhookEvent("invoice.payment_succeeded", {
    id: "in_test_succeeded",
    created: 1_800_000_010,
    parent: { subscription_details: { subscription: "sub_test_123" } }
  }));

  const mutation = database.batches[0].find((statement) => statement.sql.includes("UPDATE subscriptions"));
  assert.match(mutation.sql, /latest_invoice_status = CASE/);
  assert.equal(mutation.values[7], "paid");
  assert.equal(mutation.values[17], "active");
  assert.match(mutation.sql, /last_subscription_event_created/);
});

test("invoice action-required events record the state and prevent an active status", async () => {
  const database = createDatabase();
  await processStripeEvent(database, webhookEvent("invoice.payment_action_required", {
    id: "in_test_action_required",
    created: 1_800_000_020,
    parent: { subscription_details: { subscription: "sub_test_123" } }
  }));

  const mutation = database.batches[0].find((statement) => statement.sql.includes("UPDATE subscriptions"));
  assert.equal(mutation.values[7], "requires_action");
  assert.equal(mutation.values[17], "past_due");
});

test("duplicate and out-of-order subscription events retain timestamp guards", async () => {
  const database = createDatabase();
  const subscription = {
    id: "sub_test_ordered",
    customer: "cus_test_ordered",
    items: { data: [{ price: { unit_amount: 7900, currency: "usd" } }] },
    metadata: {
      northmark_app: "northmark",
      northmark_plan: "starter",
      northmark_subscription_id: starterSubscriptionId
    }
  };
  const newer = webhookEvent("customer.subscription.updated", {
    ...subscription,
    status: "active"
  }, "evt_subscription_newer");
  newer.created = 1_800_000_100;
  const older = webhookEvent("customer.subscription.updated", {
    ...subscription,
    status: "past_due"
  }, "evt_subscription_older");
  older.created = 1_800_000_050;

  await processStripeEvent(database, newer);
  await processStripeEvent(database, older);
  await processStripeEvent(database, older);

  assert.equal(database.batches.length, 3);
  const olderMutation = database.batches[1][1];
  assert.match(olderMutation.sql, /excluded\.last_subscription_event_created >= subscriptions\.last_subscription_event_created/);
  assert.equal(olderMutation.values[8], "past_due");
  assert.equal(olderMutation.values[12], 1_800_000_050);
  assert.match(olderMutation.sql, /processed_at IS NULL/);
});

test("leaves unmatched subscription and invoice events unprocessed for retry", async () => {
  for (const [type, object] of [
    ["customer.subscription.updated", {
      id: "sub_test_unmatched",
      status: "active",
      metadata: {}
    }],
    ["invoice.payment_failed", {
      id: "in_test_unmatched",
      parent: { subscription_details: { subscription: "sub_test_unmatched" } }
    }]
  ]) {
    const database = createDatabase();
    database.mutationChanges = false;
    const event = webhookEvent(type, object, `evt_${type.replaceAll(".", "_")}_unmatched`);

    assert.equal(await processStripeEvent(database, event), false);
    assert.equal(database.processedEvents.get(event.id), null);
    assert.ok(database.batches[0].some((statement) => /stripe_subscription_id = \?/.test(statement.sql)));
  }
});

test("does not mark a webhook event processed when the D1 batch fails", async () => {
  const database = createDatabase();
  database.batchError = new Error("D1 batch failed");
  const event = webhookEvent("customer.subscription.updated", {
    id: "sub_test_db_error",
    status: "active",
    metadata: {}
  });

  await assert.rejects(processStripeEvent(database, event), /D1 batch failed/);
  assert.equal(database.processedEvents.has(event.id), false);
});

test("associates manually shared Payment Links from their metadata", async () => {
  const database = createDatabase();
  const projectId = "17863ea3-2189-4018-a60e-c3d5e5e2e8fa";
  await processStripeEvent(database, webhookEvent("checkout.session.completed", {
    id: "cs_test_payment_link",
    mode: "subscription",
    payment_status: "paid",
    amount_total: 12900,
    currency: "usd",
    payment_link: "plink_test_manual",
    subscription: "sub_test_manual",
    customer: "cus_test_manual",
    metadata: {
      northmark_app: "northmark",
      northmark_plan: "business",
      northmark_source: "payment_link",
      northmark_project_id: projectId
    }
  }));

  const created = database.batches[0][1];
  assert.equal(created.values[5], projectId);
  assert.equal(created.values[8], "active");
  assert.equal(created.values[9], "payment_link");
  assert.match(created.sql, /stripe_subscription_id = COALESCE\(excluded\.stripe_subscription_id, subscriptions\.stripe_subscription_id\)/);

  const subscription = {
    id: "sub_test_manual",
    customer: "cus_test_manual",
    status: "past_due",
    metadata: {},
    items: { data: [{ price: { unit_amount: 12900, currency: "usd" } }] }
  };
  await processStripeEvent(database, webhookEvent("customer.subscription.updated", subscription));

  assert.match(database.batches[1][1].sql, /UPDATE subscriptions/);
  assert.equal(database.batches[1][1].values[2], "past_due");
});
