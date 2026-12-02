import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { dispatchOutbox } from "../workers/email-dispatcher/index.js";
import stagingWorker from "../workers/email-dispatcher/staging.js";

const migrationsDirectory = fileURLToPath(new URL("../migrations/", import.meta.url));
const migrations = readdirSync(migrationsDirectory).filter((name) => name.endsWith(".sql")).sort();

function createDatabase(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const migration of migrations) {
    sqlite.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  const d1 = {
    prepare(sql) {
      return {
        all: async () => ({ results: sqlite.prepare(sql).all().map((row) => ({ ...row })) }),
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
          const prepared = sqlite.prepare(statement.sql);
          if (/^\s*SELECT/i.test(statement.sql)) {
            return { results: prepared.all(...statement.values).map((row) => ({ ...row })) };
          }
          const result = prepared.run(...statement.values);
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

function insertOutbox(database, overrides = {}) {
  database.prepare(`INSERT INTO email_outbox (
    id, notification_key, recipient_email, email_type, template_id, template_data,
    status, attempt_count, next_attempt_at, lease_expires_at, idempotency_expires_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    overrides.id ?? "message-1",
    overrides.notificationKey ?? "order:order-1:paid:customer",
    overrides.recipient ?? "customer@example.com",
    overrides.type ?? "package_paid_customer",
    overrides.templateId ?? "package_payment_confirmation",
    JSON.stringify(overrides.templateData ?? {
      orderId: "order-1",
      packageId: "starter",
      customerName: "Jordan",
      amountTotal: 49900,
      currency: "usd"
    }),
    overrides.status ?? "pending",
    overrides.attemptCount ?? 0,
    overrides.nextAttemptAt ?? "2000-01-01 00:00:00",
    overrides.leaseExpiresAt ?? null,
    overrides.idempotencyExpiresAt ?? null
  );
}

function createEnvironment(database) {
  return {
    NORTHMARK_DB: database,
    RESEND_API_KEY: "re_test_unit_test",
    RESEND_FROM_EMAIL: "Northmark <hello@northmarkweb.org>",
    NORTHMARK_REPLY_TO: "hello@northmarkweb.org",
    SITE_URL: "https://northmarkweb.org",
    EMAIL_DISPATCHER_ENVIRONMENT: "production"
  };
}

function createStagingEnvironment(database, allowlist) {
  return {
    ...createEnvironment(database),
    EMAIL_DISPATCHER_ENVIRONMENT: "staging",
    ...(allowlist === undefined ? {} : { STAGING_EMAIL_RECIPIENT_ALLOWLIST: allowlist })
  };
}

test("dispatcher sends rendered HTML and text and marks the outbox row sent", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  insertOutbox(sqlite);
  let request;
  const sent = await dispatchOutbox(createEnvironment(d1), {
    fetchImpl: async (url, options) => {
      request = { url, options };
      return Response.json({ id: "re_message_1" });
    }
  });

  assert.equal(sent, 1);
  assert.equal(request.url, "https://api.resend.com/emails");
  assert.equal(request.options.headers.Authorization, "Bearer re_test_unit_test");
  assert.match(request.options.headers["Idempotency-Key"], /^northmark-[a-f0-9]{64}$/);
  const body = JSON.parse(request.options.body);
  assert.equal(body.to[0], "customer@example.com");
  assert.equal(body.from, "Northmark <hello@northmarkweb.org>");
  assert.equal(body.reply_to, "hello@northmarkweb.org");
  assert.match(body.html, /Jordan/);
  assert.match(body.text, /package is confirmed/);
  const delivered = sqlite.prepare(
    "SELECT status, provider_message_id, delivered_at, lease_token FROM email_outbox"
  ).get();
  assert.equal(delivered.status, "sent");
  assert.equal(delivered.provider_message_id, "re_message_1");
  assert.ok(delivered.delivered_at);
  assert.equal(delivered.lease_token, null);
});

test("production mode preserves delivery without a staging allowlist", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  insertOutbox(sqlite, { recipient: "customer@example.com" });
  let sends = 0;

  await dispatchOutbox({
    ...createEnvironment(d1),
    EMAIL_DISPATCHER_ENVIRONMENT: "production"
  }, {
    fetchImpl: async () => {
      sends++;
      return Response.json({ id: "re_production" });
    }
  });

  assert.equal(sends, 1);
  assert.equal(sqlite.prepare("SELECT status FROM email_outbox").get().status, "sent");
});

test("dispatcher fails closed before claiming messages when the environment marker is missing or invalid", async (t) => {
  for (const environment of [undefined, "", "stage", null]) {
    const { sqlite, d1 } = createDatabase(t);
    insertOutbox(sqlite);
    let sends = 0;
    const env = {
      ...createEnvironment(d1),
      EMAIL_DISPATCHER_ENVIRONMENT: environment
    };

    await assert.rejects(
      dispatchOutbox(env, {
        fetchImpl: async () => {
          sends++;
          return Response.json({ id: "should-not-send" });
        }
      }),
      /EMAIL_DISPATCHER_ENVIRONMENT/
    );

    const row = sqlite.prepare("SELECT status, attempt_count FROM email_outbox").get();
    assert.equal(sends, 0);
    assert.equal(row.status, "pending");
    assert.equal(row.attempt_count, 0);
  }
});

test("staging dispatcher sends to an allowlisted recipient", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  insertOutbox(sqlite);
  let sends = 0;

  await dispatchOutbox(createStagingEnvironment(d1, " CUSTOMER@example.com "), {
    fetchImpl: async () => {
      sends++;
      return Response.json({ id: "re_allowed" });
    }
  });

  assert.equal(sends, 1);
  assert.equal(sqlite.prepare("SELECT status FROM email_outbox").get().status, "sent");
});

test("staging dispatcher terminally blocks a recipient outside the allowlist without logging it", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  const blockedRecipient = "private-customer@example.com";
  insertOutbox(sqlite, { recipient: blockedRecipient });
  let sends = 0;
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  t.after(() => {
    console.error = originalError;
  });

  await dispatchOutbox(createStagingEnvironment(d1, "qa@example.com"), {
    fetchImpl: async () => {
      sends++;
      return Response.json({ id: "should-not-send" });
    }
  });

  const row = sqlite.prepare("SELECT status, retryable, last_error FROM email_outbox").get();
  assert.equal(sends, 0);
  assert.equal(row.status, "failed");
  assert.equal(row.retryable, 0);
  assert.match(row.last_error, /not on the staging email allowlist/);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], "Northmark staging email blocked by recipient allowlist");
  assert.doesNotMatch(JSON.stringify(errors), new RegExp(blockedRecipient));
});

test("staging scheduled entrypoint enforces its allowlist even when the env marker says production", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  insertOutbox(sqlite);
  let dispatch;

  await stagingWorker.scheduled({}, {
    ...createEnvironment(d1),
    EMAIL_DISPATCHER_ENVIRONMENT: "production",
    STAGING_EMAIL_RECIPIENT_ALLOWLIST: "qa@example.com"
  }, {
    waitUntil(promise) {
      dispatch = promise;
    }
  });
  await dispatch;

  assert.equal(sqlite.prepare("SELECT status, retryable FROM email_outbox").get().status, "failed");
  assert.equal(sqlite.prepare("SELECT retryable FROM email_outbox").get().retryable, 0);
});

test("staging dispatcher fails closed before claiming messages when the allowlist is missing, empty, or invalid", async (t) => {
  for (const allowlist of [undefined, " , ", "not-an-email"]) {
    const { sqlite, d1 } = createDatabase(t);
    insertOutbox(sqlite);
    let sends = 0;

    await assert.rejects(
      dispatchOutbox(createStagingEnvironment(d1, allowlist), {
        fetchImpl: async () => {
          sends++;
          return Response.json({ id: "should-not-send" });
        }
      }),
      /STAGING_EMAIL_RECIPIENT_ALLOWLIST/
    );

    const row = sqlite.prepare("SELECT status, attempt_count FROM email_outbox").get();
    assert.equal(sends, 0);
    assert.equal(row.status, "pending");
    assert.equal(row.attempt_count, 0);
  }
});

test("staging dispatcher supports multiple allowlisted recipients", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  insertOutbox(sqlite, { id: "message-a", recipient: "first@example.com" });
  insertOutbox(sqlite, {
    id: "message-b",
    notificationKey: "order:order-2:paid:customer",
    recipient: "second@example.com"
  });
  const recipients = [];

  await dispatchOutbox(createStagingEnvironment(d1, "first@example.com, SECOND@example.com"), {
    fetchImpl: async (_url, options) => {
      recipients.push(JSON.parse(options.body).to[0]);
      return Response.json({ id: `re_${recipients.length}` });
    }
  });

  assert.deepEqual(recipients.sort(), ["first@example.com", "second@example.com"]);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM email_outbox WHERE status = 'sent'").get().count, 2);
});

test("a blocked staging message cannot be retried after the allowlist changes", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  insertOutbox(sqlite, { recipient: "later-allowed@example.com" });
  let sends = 0;

  await dispatchOutbox(createStagingEnvironment(d1, "qa@example.com"), {
    fetchImpl: async () => {
      sends++;
      return Response.json({ id: "should-not-send" });
    }
  });
  sqlite.prepare("UPDATE email_outbox SET next_attempt_at = '2000-01-01 00:00:00'").run();
  await dispatchOutbox(createStagingEnvironment(d1, "later-allowed@example.com"), {
    fetchImpl: async () => {
      sends++;
      return Response.json({ id: "should-still-not-send" });
    }
  });

  const row = sqlite.prepare("SELECT status, retryable, attempt_count FROM email_outbox").get();
  assert.equal(sends, 0);
  assert.equal(row.status, "failed");
  assert.equal(row.retryable, 0);
  assert.equal(row.attempt_count, 1);
});

test("retry uses the same Resend idempotency key after an uncertain request result", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  insertOutbox(sqlite);
  const keys = [];
  await dispatchOutbox(createEnvironment(d1), {
    fetchImpl: async (_url, options) => {
      keys.push(options.headers["Idempotency-Key"]);
      throw new Error("network timeout");
    }
  });
  sqlite.prepare("UPDATE email_outbox SET next_attempt_at = '2000-01-01 00:00:00'").run();
  await dispatchOutbox(createEnvironment(d1), {
    fetchImpl: async (_url, options) => {
      keys.push(options.headers["Idempotency-Key"]);
      return Response.json({ id: "re_message_1" });
    }
  });

  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(sqlite.prepare("SELECT status FROM email_outbox").get().status, "sent");
});

test("expired processing leases are reclaimed and delivered", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  insertOutbox(sqlite, {
    status: "processing",
    attemptCount: 1,
    leaseExpiresAt: "2000-01-01 00:00:00",
    idempotencyExpiresAt: "2999-01-01 00:00:00"
  });
  let sends = 0;
  await dispatchOutbox(createEnvironment(d1), {
    fetchImpl: async () => {
      sends++;
      return Response.json({ id: "recovered" });
    }
  });

  assert.equal(sends, 1);
  assert.equal(sqlite.prepare("SELECT status, attempt_count FROM email_outbox").get().status, "sent");
  assert.equal(sqlite.prepare("SELECT attempt_count FROM email_outbox").get().attempt_count, 2);
});

test("uncertain sends are not retried after Resend idempotency expires", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  insertOutbox(sqlite, {
    status: "processing",
    attemptCount: 1,
    leaseExpiresAt: "2000-01-01 00:00:00",
    idempotencyExpiresAt: "2000-01-01 00:00:00"
  });
  let sends = 0;
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  t.after(() => {
    console.error = originalError;
  });
  await dispatchOutbox(createEnvironment(d1), {
    fetchImpl: async () => {
      sends++;
      return Response.json({ id: "should-not-send" });
    }
  });

  assert.equal(sends, 0);
  assert.equal(sqlite.prepare("SELECT status, retryable FROM email_outbox").get().status, "failed");
  assert.equal(sqlite.prepare("SELECT retryable FROM email_outbox").get().retryable, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0][0], /exhausted automatic delivery/);
  assert.deepEqual(errors[0][1], { count: 1 });

  await dispatchOutbox(createEnvironment(d1), { fetchImpl: async () => assert.fail("terminal rows must not be sent") });
  assert.equal(errors.length, 1);
});

test("onboarding reminders issue an independently valid bearer token", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  sqlite.prepare(`INSERT INTO orders (
    id, package_id, amount_total, currency, status, project_status, customer_name,
    customer_email, paid_at
  ) VALUES ('order-reminder', 'starter', 49900, 'usd', 'paid', 'awaiting_onboarding',
    'Casey', 'casey@example.com', datetime('now', '-4 days'))`).run();
  let email;
  await dispatchOutbox(createEnvironment(d1), {
    fetchImpl: async (_url, options) => {
      email = JSON.parse(options.body);
      return Response.json({ id: "re_reminder" });
    }
  });

  assert.match(email.subject, /Reminder: share your website details/);
  const rawToken = email.html.match(/https:\/\/northmarkweb\.org\/onboarding#([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(rawToken);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawToken)));
  const tokenHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  assert.equal(sqlite.prepare("SELECT token_hash FROM onboarding_access_tokens").get().token_hash, tokenHash);
  assert.equal(sqlite.prepare("SELECT onboarding_reminder_count FROM orders").get().onboarding_reminder_count, 1);
  assert.equal(sqlite.prepare("SELECT status FROM email_outbox").get().status, "sent");
  assert.equal(
    JSON.parse(sqlite.prepare("SELECT template_data FROM email_outbox").get().template_data).onboardingUrl,
    null
  );
});
