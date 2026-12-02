import { isAllowedOrigin, isValidEmail, jsonResponse, readJsonBody } from "./http.js";

const projectStatuses = new Set([
  "awaiting_onboarding",
  "onboarding_submitted",
  "in_progress",
  "awaiting_customer_review",
  "completed",
  "cancelled"
]);
const transitions = {
  awaiting_onboarding: new Set(["in_progress", "cancelled"]),
  onboarding_submitted: new Set(["in_progress", "awaiting_customer_review", "cancelled"]),
  in_progress: new Set(["awaiting_customer_review", "completed", "cancelled"]),
  awaiting_customer_review: new Set(["in_progress", "completed", "cancelled"]),
  completed: new Set(),
  cancelled: new Set()
};

function response(body, status = 200) {
  return jsonResponse(body, status);
}

function validStatus(status) {
  return typeof status === "string" && projectStatuses.has(status);
}

export async function listOwnerOrders(database) {
  const result = await database.prepare(`SELECT
      order_record.id,
      order_record.package_id AS packageId,
      order_record.status AS paymentStatus,
      order_record.project_status AS projectStatus,
      order_record.onboarding_status AS onboardingStatus,
      order_record.amount_total AS amountTotal,
      order_record.currency,
      order_record.customer_name AS customerName,
      order_record.customer_email AS customerEmail,
      order_record.created_at AS createdAt,
      order_record.paid_at AS paidAt,
      order_record.updated_at AS updatedAt,
      (SELECT group_concat(subscription.status, ',')
        FROM subscriptions AS subscription
        WHERE lower(subscription.customer_email) = lower(order_record.customer_email)
      ) AS maintenanceStatuses
    FROM orders AS order_record
    ORDER BY order_record.created_at DESC
    LIMIT 200`).all();
  return result.results ?? [];
}

export async function getOwnerOrder(database, orderId) {
  const order = await database.prepare(`SELECT
      id, package_id AS packageId, status AS paymentStatus,
      project_status AS projectStatus, onboarding_status AS onboardingStatus,
      amount_total AS amountTotal, currency,
      customer_name AS customerName, customer_email AS customerEmail,
      stripe_checkout_session_id AS checkoutSessionId,
      stripe_payment_intent_id AS paymentIntentId,
      created_at AS createdAt, paid_at AS paidAt, updated_at AS updatedAt
    FROM orders WHERE id = ?`).bind(orderId).first();
  if (!order) return null;

  const [submission, files, history, subscriptions, emailHistory] = await Promise.all([
    database.prepare(`SELECT status, data_json AS dataJson, created_at AS createdAt,
        updated_at AS updatedAt, submitted_at AS submittedAt
      FROM onboarding_submissions WHERE order_id = ?`).bind(orderId).first(),
    database.prepare(`SELECT id, original_name AS name, content_type AS contentType,
        byte_size AS byteSize, created_at AS createdAt
      FROM onboarding_files WHERE order_id = ? ORDER BY created_at`).bind(orderId).all(),
    database.prepare(`SELECT from_status AS fromStatus, to_status AS toStatus,
        actor, note, created_at AS createdAt
      FROM order_status_history WHERE order_id = ? ORDER BY created_at DESC`).bind(orderId).all(),
    database.prepare(`SELECT plan_id AS planId, status, amount_total AS amountTotal,
        currency, current_period_end AS currentPeriodEnd, created_at AS createdAt
      FROM subscriptions WHERE lower(customer_email) = lower(?)
      ORDER BY created_at DESC`).bind(order.customerEmail ?? "").all(),
    database.prepare(`SELECT email_type AS emailType, status, attempt_count AS attemptCount,
        last_error AS lastError, created_at AS createdAt, delivered_at AS deliveredAt
      FROM email_outbox
      WHERE notification_key LIKE ? OR recipient_email = ?
      ORDER BY created_at DESC LIMIT 50`)
      .bind(`order:${orderId}:%`, order.customerEmail ?? "").all()
  ]);
  return {
    ...order,
    onboarding: submission ? {
      status: submission.status,
      data: JSON.parse(submission.dataJson),
      createdAt: submission.createdAt,
      updatedAt: submission.updatedAt,
      submittedAt: submission.submittedAt
    } : null,
    files: files.results ?? [],
    statusHistory: history.results ?? [],
    subscriptions: subscriptions.results ?? [],
    emailHistory: emailHistory.results ?? []
  };
}

export async function updateOwnerOrder(request, env, orderId) {
  if (request.method !== "PATCH") return response({ error: "Only PATCH is allowed." }, 405);
  if (!env.NORTHMARK_DB) return response({ error: "Order management is not configured." }, 503);
  if (!isAllowedOrigin(request, env.SITE_URL)) {
    return response({ error: "Request origin is not allowed." }, 403);
  }
  const parsed = await readJsonBody(request, 8 * 1024);
  if (parsed.error) return response({ error: parsed.error }, parsed.status);
  const { status, note } = parsed.value ?? {};
  if (!validStatus(status) || (note !== undefined && (typeof note !== "string" || note.length > 500))) {
    return response({ error: "Choose a valid project status and a note under 500 characters." }, 400);
  }

  const existing = await env.NORTHMARK_DB.prepare(`SELECT id, project_status, package_id,
      customer_name, customer_email, amount_total, currency
    FROM orders WHERE id = ? AND status = 'paid'`).bind(orderId).first();
  if (!existing) return response({ error: "Paid order was not found." }, 404);
  if (existing.project_status === status) return response({ status, unchanged: true });
  if (!transitions[existing.project_status]?.has(status)) {
    return response({ error: "This project status transition is not allowed." }, 409);
  }

  const historyId = crypto.randomUUID();
  const commonData = JSON.stringify({
    orderId,
    packageId: existing.package_id,
    customerName: existing.customer_name,
    customerEmail: existing.customer_email,
    amountTotal: existing.amount_total,
    currency: existing.currency,
    projectStatus: status,
    statusNote: typeof note === "string" ? note.trim() : null,
    dashboardUrl: new URL("/admin/orders", env.SITE_URL).href
  });
  const ownerEmail = typeof env.NORTHMARK_OWNER_EMAIL === "string"
    ? env.NORTHMARK_OWNER_EMAIL.trim()
    : "";
  const statements = [
    env.NORTHMARK_DB.prepare(`UPDATE orders
      SET project_status = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'paid' AND project_status = ?`)
      .bind(status, orderId, existing.project_status),
    env.NORTHMARK_DB.prepare(`INSERT INTO order_status_history (
      id, order_id, from_status, to_status, actor, note
    ) SELECT ?, ?, ?, ?, 'owner', ?
      WHERE changes() > 0`)
      .bind(historyId, orderId, existing.project_status, status, note?.trim() || null)
  ];

  if (isValidEmail(existing.customer_email)) {
    statements.push(env.NORTHMARK_DB.prepare(`INSERT OR IGNORE INTO email_outbox (
        id, notification_key, recipient_email, email_type, template_id, template_data
      )
      SELECT ?, ?, ?, 'project_status_update_customer', 'project_status_update_customer', ?
      WHERE EXISTS (SELECT 1 FROM order_status_history WHERE id = ?)`)
      .bind(
        crypto.randomUUID(),
        `order:${orderId}:project_status:${historyId}:customer`,
        existing.customer_email,
        commonData,
        historyId
      ));
  }
  if (isValidEmail(ownerEmail)) {
    statements.push(env.NORTHMARK_DB.prepare(`INSERT OR IGNORE INTO email_outbox (
        id, notification_key, recipient_email, email_type, template_id, template_data
      )
      SELECT ?, ?, ?, 'project_status_update_owner', 'project_status_update_owner', ?
      WHERE EXISTS (SELECT 1 FROM order_status_history WHERE id = ?)`)
      .bind(
        crypto.randomUUID(),
        `order:${orderId}:project_status:${historyId}:owner`,
        ownerEmail,
        commonData,
        historyId
      ));
  }

  const results = await env.NORTHMARK_DB.batch(statements);
  if (!results?.[0]?.meta?.changes) {
    return response({ error: "The order changed while you were updating it. Reload and try again." }, 409);
  }
  return response({ status, historyId });
}
