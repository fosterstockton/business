import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { onRequest as listOrders } from "../functions/api/admin/orders.js";
import { updateOwnerOrder } from "../functions/_shared/orders.js";

const migrationsDirectory = fileURLToPath(new URL("../migrations/", import.meta.url));
const migrations = readdirSync(migrationsDirectory).filter((name) => name.endsWith(".sql")).sort();
const orderId = "15b7c03a-6b58-4e8d-a3d9-853b23f5c2a8";
const siteUrl = "https://northmarkweb.org";

function createDatabase(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const migration of migrations) sqlite.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  sqlite.prepare(`INSERT INTO orders (
    id, package_id, amount_total, currency, status, project_status, customer_name, customer_email
  ) VALUES (?, 'business', 79900, 'usd', 'paid', 'awaiting_onboarding',
    'Casey Customer', 'casey@example.com')`).run(orderId);
  const d1 = {
    prepare(sql) {
      return {
        all: async () => ({ results: sqlite.prepare(sql).all().map((row) => ({ ...row })) }),
        first: async () => sqlite.prepare(sql).get() ?? null,
        bind(...values) {
          return {
            sql,
            values,
            run: async () => sqlite.prepare(sql).run(...values),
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

function statusRequest(status, note = "Please review the new draft.") {
  return new Request(`${siteUrl}/api/admin/orders/${orderId}`, {
    method: "PATCH",
    headers: { Origin: siteUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ status, note })
  });
}

test("owner project status updates are validated and enqueue notices atomically", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  const env = {
    NORTHMARK_DB: d1,
    SITE_URL: siteUrl,
    NORTHMARK_OWNER_EMAIL: "owner@northmarkweb.org"
  };

  const response = await updateOwnerOrder(statusRequest("in_progress"), env, orderId);
  assert.equal(response.status, 200);
  assert.equal(sqlite.prepare("SELECT project_status FROM orders WHERE id = ?").get(orderId).project_status, "in_progress");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM order_status_history WHERE order_id = ?").get(orderId).count, 1);
  const notices = sqlite.prepare("SELECT notification_key, email_type, recipient_email FROM email_outbox ORDER BY email_type").all();
  assert.deepEqual(notices.map((notice) => notice.email_type), [
    "project_status_update_customer",
    "project_status_update_owner"
  ]);
  assert.ok(notices.every((notice) => notice.notification_key.includes(orderId)));
  assert.equal(notices[0].recipient_email, "casey@example.com");
  assert.equal(notices[1].recipient_email, "owner@northmarkweb.org");

  assert.equal((await updateOwnerOrder(statusRequest("awaiting_onboarding"), env, orderId)).status, 409);
  assert.equal((await updateOwnerOrder(
    new Request(`${siteUrl}/api/admin/orders/${orderId}`, {
      method: "PATCH",
      headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
      body: JSON.stringify({ status: "completed" })
    }),
    env,
    orderId
  )).status, 403);
});

test("admin order listing denies access without verified Cloudflare Access configuration", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  const response = await listOrders({
    request: new Request(`${siteUrl}/api/admin/orders`),
    env: { NORTHMARK_DB: d1, SITE_URL: siteUrl, NORTHMARK_OWNER_EMAIL: "owner@northmarkweb.org" }
  });

  assert.equal(response.status, 403);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM orders").get().count, 1);
});
