import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { handleOnboarding } from "../functions/_shared/onboarding.js";
import { processStripeEvent } from "../functions/_shared/webhook.js";

const migrationsDirectory = fileURLToPath(new URL("../migrations/", import.meta.url));
const migrations = readdirSync(migrationsDirectory).filter((name) => name.endsWith(".sql")).sort();
const orderId = "15b7c03a-6b58-4e8d-a3d9-853b23f5c2a8";
const siteUrl = "https://northmarkweb.org";

function createDatabase(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const migration of migrations) sqlite.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  const d1 = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            sql,
            values,
            run: async () => {
              const result = sqlite.prepare(sql).run(...values);
              return { meta: { changes: Number(result.changes) } };
            },
            first: async () => sqlite.prepare(sql).get(...values) ?? null,
            all: async () => ({ results: sqlite.prepare(sql).all(...values).map((row) => ({ ...row })) })
          };
        }
      };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => {
          const result = sqlite.prepare(statement.sql).run(...statement.values);
          return { meta: { changes: Number(result.changes) } };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
  return { sqlite, d1 };
}

async function seedPaidOrder(sqlite, d1) {
  sqlite.prepare(`INSERT INTO orders (
    id, checkout_request_id, package_id, amount_total, currency, status
  ) VALUES (?, ?, 'starter', 49900, 'usd', 'pending')`).run(
    orderId,
    "28dd7355-d0b4-41d9-b2d4-8e7ff83b328d"
  );
  const event = {
    id: "evt_paid_order_onboarding",
    type: "checkout.session.completed",
    livemode: false,
    created: 1_800_000_000,
    data: {
      object: {
        id: "cs_test_onboarding",
        mode: "payment",
        payment_status: "paid",
        amount_total: 49900,
        currency: "usd",
        customer_details: { name: "Jordan Doe", email: "jordan@example.com" },
        metadata: {
          northmark_app: "northmark",
          northmark_order_id: orderId,
          northmark_package: "starter"
        }
      }
    }
  };
  assert.equal(await processStripeEvent(d1, event, {
    ownerEmail: "owner@northmarkweb.org",
    siteUrl
  }), true);
}

function onboardingRequest(token, method = "GET", data, origin = siteUrl) {
  return new Request(`${siteUrl}/api/onboarding`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(origin ? { Origin: origin } : {}),
      ...(data ? { "Content-Type": "application/json" } : {})
    },
    body: data ? JSON.stringify(data) : undefined
  });
}

test("paid package payment stores a hashed onboarding token and queues a welcome link", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  await seedPaidOrder(sqlite, d1);
  const order = sqlite.prepare(`SELECT status, project_status, onboarding_token_hash,
      onboarding_token_expires_at FROM orders WHERE id = ?`).get(orderId);
  assert.equal(order.status, "paid");
  assert.equal(order.project_status, "awaiting_onboarding");
  assert.match(order.onboarding_token_hash, /^[a-f0-9]{64}$/);
  assert.ok(order.onboarding_token_expires_at);

  const invitation = sqlite.prepare(`SELECT template_data FROM email_outbox
    WHERE notification_key = ?`).get(`order:${orderId}:onboarding:customer`);
  assert.ok(invitation);
  const onboardingUrl = JSON.parse(invitation.template_data).onboardingUrl;
  assert.match(onboardingUrl, /^https:\/\/northmarkweb\.org\/onboarding#[A-Za-z0-9_-]{43}$/);
  const rawToken = onboardingUrl.split("#")[1];
  assert.notEqual(order.onboarding_token_hash, rawToken);

  const env = { NORTHMARK_DB: d1, SITE_URL: siteUrl, NORTHMARK_OWNER_EMAIL: "owner@northmarkweb.org" };
  const response = await handleOnboarding(onboardingRequest(rawToken), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.order.packageId, "starter");
  assert.equal(body.order.onboardingStatus, "not_started");
});

test("onboarding requires the paid-order bearer token and same-origin writes", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  await seedPaidOrder(sqlite, d1);
  const invitation = sqlite.prepare("SELECT template_data FROM email_outbox WHERE email_type = 'onboarding_invitation'").get();
  const token = JSON.parse(invitation.template_data).onboardingUrl.split("#")[1];
  const env = { NORTHMARK_DB: d1, SITE_URL: siteUrl, NORTHMARK_OWNER_EMAIL: "owner@northmarkweb.org" };

  assert.equal((await handleOnboarding(onboardingRequest("A".repeat(43)), env)).status, 404);
  assert.equal((await handleOnboarding(onboardingRequest(token, "POST", { action: "save", data: {} }, "https://evil.example"), env)).status, 403);

  const invalid = await handleOnboarding(onboardingRequest(token, "POST", {
    action: "submit",
    data: {
      businessName: "Example",
      industry: "Services",
      businessDescription: "A local business.",
      servicesProducts: "Consulting",
      targetAudience: "Local customers",
      preferredStyle: "Simple and clear",
      contactName: "Jordan",
      contactEmail: "jordan@example.com",
      communicationMethod: "email",
      pages: ["Home", "About", "Services", "Contact", "Extra"]
    }
  }), env);
  assert.equal(invalid.status, 400);
});

test("valid onboarding submission is saved atomically with order status and owner notice", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  await seedPaidOrder(sqlite, d1);
  const invitation = sqlite.prepare("SELECT template_data FROM email_outbox WHERE email_type = 'onboarding_invitation'").get();
  const token = JSON.parse(invitation.template_data).onboardingUrl.split("#")[1];
  const env = { NORTHMARK_DB: d1, SITE_URL: siteUrl, NORTHMARK_OWNER_EMAIL: "owner@northmarkweb.org" };
  const response = await handleOnboarding(onboardingRequest(token, "POST", {
    action: "submit",
    data: {
      businessName: "Jordan's Studio",
      industry: "Creative services",
      businessDescription: "A neighborhood design studio.",
      servicesProducts: "Branding and print design.",
      targetAudience: "Local independent businesses.",
      preferredStyle: "Warm, accessible, and minimal.",
      contactName: "Jordan Doe",
      contactEmail: "jordan@example.com",
      communicationMethod: "email",
      pages: ["Home", "About", "Services", "Contact"]
    }
  }), env);

  assert.equal(response.status, 200);
  assert.equal(sqlite.prepare("SELECT onboarding_status FROM orders WHERE id = ?").get(orderId).onboarding_status, "submitted");
  assert.equal(sqlite.prepare("SELECT project_status FROM orders WHERE id = ?").get(orderId).project_status, "onboarding_submitted");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM order_status_history WHERE order_id = ?").get(orderId).count, 1);
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM email_outbox WHERE email_type = 'onboarding_completed_owner'").get().count,
    1
  );
  assert.equal((await handleOnboarding(onboardingRequest(token), env)).status, 404);
  assert.equal((await handleOnboarding(onboardingRequest(token, "POST", {
    action: "save",
    data: { additionalNotes: "Late edit" }
  }), env)).status, 404);
});
