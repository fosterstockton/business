import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { processStripeEvent } from "../functions/_shared/webhook.js";

const migrationsDirectory = fileURLToPath(new URL("../migrations/", import.meta.url));
const migrationFiles = readdirSync(migrationsDirectory)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const subscriptionId = "sub_sqlite_integration";

function applyMigrations(database, { through = migrationFiles.at(-1), after = null } = {}) {
  let shouldApply = after === null;
  for (const migration of migrationFiles) {
    if (!shouldApply) {
      if (migration === after) shouldApply = true;
      continue;
    }
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
    if (migration === through) return;
  }
}

function createD1Adapter(database) {
  return {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            sql,
            values,
            run: async () => database.prepare(sql).run(...values),
            first: async () => database.prepare(sql).get(...values) ?? null
          };
        }
      };
    },
    async batch(statements) {
      database.exec("BEGIN");
      try {
        const results = statements.map(({ sql, values }) => database.prepare(sql).run(...values));
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    }
  };
}

function seedSubscription(database, overrides = {}) {
  database.prepare(`INSERT INTO subscriptions (
    id, stripe_subscription_id, plan_id, amount_total, currency, status, source,
    customer_name, customer_email, customer_contact_event_created
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "local-subscription",
    subscriptionId,
    "starter",
    7900,
    "usd",
    "active",
    "website",
    overrides.customerName ?? null,
    overrides.customerEmail ?? "subscriber@example.com",
    overrides.contactEventCreated ?? null
  );
}

function createMigratedDatabase(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  applyMigrations(sqlite);
  seedSubscription(sqlite);
  return { sqlite, d1: createD1Adapter(sqlite) };
}

function invoiceEvent(type, invoiceId, created, overrides = {}) {
  return {
    id: overrides.eventId ?? `evt_${type.replaceAll(".", "_")}_${created}`,
    type,
    livemode: false,
    created,
    data: {
      object: {
        id: invoiceId,
        created: overrides.invoiceCreated ?? 1_800_000_000,
        amount_paid: 7900,
        amount_due: 7900,
        currency: "usd",
        customer_name: overrides.customerName,
        customer_email: overrides.customerEmail,
        billing_reason: overrides.billingReason,
        parent: { subscription_details: { subscription: subscriptionId } }
      }
    }
  };
}

function outboxRows(database) {
  return database.prepare(`SELECT notification_key, recipient_email, email_type, status
    FROM email_outbox ORDER BY notification_key`).all().map((row) => ({ ...row }));
}

function queryOne(database, sql, ...values) {
  const result = database.prepare(sql).get(...values);
  return result ? { ...result } : null;
}

async function assertOlderInvoiceEventDoesNotNotify(type, t) {
  const { sqlite, d1 } = createMigratedDatabase(t);
  await processStripeEvent(d1, invoiceEvent("invoice.paid", "in_ordered", 200, {
    eventId: "evt_invoice_paid_first"
  }));
  const staleEvent = invoiceEvent(type, "in_ordered", 190, {
    eventId: `evt_${type.replaceAll(".", "_")}_stale`
  });

  assert.equal(await processStripeEvent(d1, staleEvent), true);
  assert.deepEqual(outboxRows(sqlite), [{
    notification_key: "invoice:in_ordered:paid:customer",
    recipient_email: "subscriber@example.com",
    email_type: "maintenance_payment_receipt",
    status: "pending"
  }]);
  assert.notEqual(
    sqlite.prepare("SELECT processed_at FROM stripe_webhook_events WHERE event_id = ?").get(staleEvent.id).processed_at,
    null
  );
  assert.deepEqual(
    queryOne(sqlite, "SELECT latest_event_id, status FROM stripe_invoice_states WHERE invoice_id = ?", "in_ordered"),
    { latest_event_id: "evt_invoice_paid_first", status: "paid" }
  );
  assert.deepEqual(
    queryOne(sqlite, "SELECT status, latest_invoice_status FROM subscriptions WHERE stripe_subscription_id = ?", subscriptionId),
    { status: "active", latest_invoice_status: "paid" }
  );
}

test("migrations preserve existing subscription data and backfill the latest invoice state", (t) => {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  applyMigrations(sqlite, { through: "0006_subscription_billing_periods.sql" });
  sqlite.prepare(`INSERT INTO orders (
    id, package_id, amount_total, currency, status, customer_name, customer_email
  ) VALUES (?, 'starter', 49900, 'usd', 'paid', 'Existing Customer', 'existing@example.com')`)
    .run("existing-paid-order");
  sqlite.prepare(`INSERT INTO subscriptions (
    id, stripe_subscription_id, plan_id, amount_total, currency, status, source,
    latest_invoice_id, latest_invoice_status, latest_invoice_created,
    latest_invoice_event_created
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "existing-subscription",
    "sub_existing",
    "starter",
    7900,
    "usd",
    "active",
    "website",
    "in_existing_paid",
    "paid",
    1_799_999_900,
    1_799_999_950
  );
  applyMigrations(sqlite, { after: "0006_subscription_billing_periods.sql" });

  assert.equal(
    sqlite.prepare("SELECT status FROM subscriptions WHERE id = ?").get("existing-subscription").status,
    "active"
  );
  const existingOrder = sqlite.prepare(`SELECT status, project_status, onboarding_status, paid_at,
      customer_name, customer_email FROM orders WHERE id = ?`).get("existing-paid-order");
  assert.equal(existingOrder.status, "paid");
  assert.equal(existingOrder.project_status, "awaiting_onboarding");
  assert.equal(existingOrder.onboarding_status, "not_started");
  assert.ok(existingOrder.paid_at);
  assert.equal(existingOrder.customer_name, "Existing Customer");
  assert.equal(existingOrder.customer_email, "existing@example.com");
  assert.deepEqual(
    queryOne(sqlite, "SELECT latest_event_created, latest_event_id, status, state_changed FROM stripe_invoice_states WHERE invoice_id = ?", "in_existing_paid"),
    {
      latest_event_created: 1_799_999_950,
      latest_event_id: null,
      status: "paid",
      state_changed: 0
    }
  );
  assert.ok(sqlite.prepare("PRAGMA table_info(email_outbox)").all()
    .some((column) => column.name === "lease_expires_at"));
});

test("an older payment-failed event after invoice.paid is processed without a failure notice", async (t) => {
  await assertOlderInvoiceEventDoesNotNotify("invoice.payment_failed", t);
});

test("an older action-required event after invoice.paid is processed without a notice", async (t) => {
  await assertOlderInvoiceEventDoesNotNotify("invoice.payment_action_required", t);
});

test("a genuinely newer payment-failed event changes invoice state and enqueues a notice", async (t) => {
  const { sqlite, d1 } = createMigratedDatabase(t);
  await processStripeEvent(d1, invoiceEvent("invoice.paid", "in_newer_failure", 200, {
    eventId: "evt_invoice_paid_before_failure"
  }));
  const failedEvent = invoiceEvent("invoice.payment_failed", "in_newer_failure", 201, {
    eventId: "evt_invoice_failure_newer"
  });

  assert.equal(await processStripeEvent(d1, failedEvent), true);
  assert.deepEqual(outboxRows(sqlite), [
    {
      notification_key: "invoice:in_newer_failure:paid:customer",
      recipient_email: "subscriber@example.com",
      email_type: "maintenance_payment_receipt",
      status: "pending"
    },
    {
      notification_key: "invoice:in_newer_failure:payment_failed:customer",
      recipient_email: "subscriber@example.com",
      email_type: "maintenance_payment_failed",
      status: "pending"
    }
  ]);
  assert.deepEqual(
    queryOne(sqlite, "SELECT latest_event_id, status FROM stripe_invoice_states WHERE invoice_id = ?", "in_newer_failure"),
    { latest_event_id: failedEvent.id, status: "payment_failed" }
  );
  assert.deepEqual(
    queryOne(sqlite, "SELECT status, latest_invoice_status FROM subscriptions WHERE stripe_subscription_id = ?", subscriptionId),
    { status: "past_due", latest_invoice_status: "payment_failed" }
  );
});

test("invoice.paid and invoice.payment_succeeded retain one receipt intent", async (t) => {
  const { sqlite, d1 } = createMigratedDatabase(t);
  const paidEvent = invoiceEvent("invoice.paid", "in_paid_deduplicated", 200, {
    eventId: "evt_paid_deduplicated"
  });
  await processStripeEvent(d1, paidEvent);
  await processStripeEvent(d1, paidEvent);
  await processStripeEvent(d1, invoiceEvent("invoice.payment_succeeded", "in_paid_deduplicated", 201, {
    eventId: "evt_payment_succeeded_deduplicated"
  }));

  assert.equal(
    queryOne(sqlite, "SELECT COUNT(*) AS count FROM stripe_webhook_events WHERE event_id = ?", paidEvent.id).count,
    1
  );
  assert.deepEqual(outboxRows(sqlite), [{
    notification_key: "invoice:in_paid_deduplicated:paid:customer",
    recipient_email: "subscriber@example.com",
    email_type: "maintenance_payment_receipt",
    status: "pending"
  }]);
});

test("missing or malformed invoice email does not fail the webhook or add an undeliverable row", async (t) => {
  const { sqlite, d1 } = createMigratedDatabase(t);
  sqlite.prepare(`UPDATE subscriptions SET customer_email = NULL
    WHERE stripe_subscription_id = ?`).run(subscriptionId);
  const event = invoiceEvent("invoice.paid", "in_missing_email", 200, {
    customerEmail: "not-an-email"
  });

  test("initial maintenance invoice queues one confirmation and an owner notice", async (t) => {
    const { sqlite, d1 } = createMigratedDatabase(t);
    const event = invoiceEvent("invoice.paid", "in_subscription_create", 200, {
      eventId: "evt_subscription_create_paid",
      billingReason: "subscription_create"
    });
    await processStripeEvent(d1, event, { ownerEmail: "owner@northmarkweb.org" });

    assert.deepEqual(outboxRows(sqlite).map(({ notification_key, email_type }) => ({
      notification_key,
      email_type
    })), [
      {
        notification_key: `subscription:${subscriptionId}:new:owner`,
        email_type: "new_maintenance_subscription_owner"
      },
      {
        notification_key: `subscription:${subscriptionId}:welcome:customer`,
        email_type: "maintenance_subscription_confirmation"
      }
    ]);
    const confirmation = sqlite.prepare(`SELECT template_data FROM email_outbox
      WHERE email_type = 'maintenance_subscription_confirmation'`).get();
    assert.equal(JSON.parse(confirmation.template_data).customerEmail, "subscriber@example.com");
  });

  test("older subscription cancellation cannot enqueue notices after a newer active event", async (t) => {
    const { sqlite, d1 } = createMigratedDatabase(t);
    const newer = {
      id: "evt_subscription_active_newer",
      type: "customer.subscription.updated",
      livemode: false,
      created: 201,
      data: { object: { id: subscriptionId, status: "active", customer: "cus_sqlite" } }
    };
    await processStripeEvent(d1, newer);
    const staleCancellation = {
      id: "evt_subscription_canceled_stale",
      type: "customer.subscription.deleted",
      livemode: false,
      created: 199,
      data: { object: { id: subscriptionId, status: "canceled", customer: "cus_sqlite" } }
    };

    assert.equal(await processStripeEvent(d1, staleCancellation, {
      ownerEmail: "owner@northmarkweb.org"
    }), true);
    assert.equal(sqlite.prepare("SELECT status FROM subscriptions WHERE stripe_subscription_id = ?")
      .get(subscriptionId).status, "active");
    assert.deepEqual(outboxRows(sqlite), []);
  });

  assert.equal(await processStripeEvent(d1, event), true);
  assert.deepEqual(outboxRows(sqlite), []);
  assert.notEqual(
    queryOne(sqlite, "SELECT processed_at FROM stripe_webhook_events WHERE event_id = ?", event.id).processed_at,
    null
  );
});

test("newer invoice contact data refreshes subscription details without older invoice snapshots overwriting it", async (t) => {
  const { sqlite, d1 } = createMigratedDatabase(t);
  sqlite.prepare(`UPDATE subscriptions
    SET customer_name = ?, customer_email = ?, customer_contact_event_created = ?
    WHERE stripe_subscription_id = ?`).run(
    "Old Name",
    "old@example.com",
    100,
    subscriptionId
  );

  await processStripeEvent(d1, invoiceEvent("invoice.paid", "in_contact_new", 210, {
    invoiceCreated: 200,
    customerName: "Current Name",
    customerEmail: "current@example.com"
  }));
  await processStripeEvent(d1, invoiceEvent("invoice.paid", "in_contact_old", 230, {
    invoiceCreated: 150,
    customerName: "Stale Name",
    customerEmail: "stale@example.com"
  }));

  assert.deepEqual(
    queryOne(sqlite, `SELECT customer_name, customer_email, customer_contact_event_created
      FROM subscriptions WHERE stripe_subscription_id = ?`, subscriptionId),
    {
      customer_name: "Current Name",
      customer_email: "current@example.com",
      customer_contact_event_created: 200
    }
  );
});
