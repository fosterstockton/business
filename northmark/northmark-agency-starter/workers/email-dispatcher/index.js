import { isValidEmail } from "../../functions/_shared/http.js";
import { renderEmail } from "../../functions/_shared/email-templates.js";
import { createOnboardingCredential } from "../../functions/_shared/onboarding.js";

const claimLimit = 10;
const leaseMinutes = 5;
const maxAttempts = 8;
const maxIdempotencyAgeHours = 24;
const retryDelaysSeconds = [60, 300, 1800, 7200, 21600, 43200, 86400];
const reminderDue = `(
  (onboarding_reminder_count = 0 AND paid_at <= datetime('now', '-3 days'))
  OR (onboarding_reminder_count = 1 AND onboarding_reminded_at <= datetime('now', '-4 days'))
  OR (onboarding_reminder_count = 2 AND onboarding_reminded_at <= datetime('now', '-7 days'))
)`;

function senderAddress(value) {
  if (typeof value !== "string" || /[\r\n]/.test(value)) return null;
  const match = value.trim().match(/^(?:[^<>]{1,100}\s+)?<([^<>]+)>$/);
  const address = match ? match[1] : value.trim();
  if (!isValidEmail(address) || address.split("@")[1].toLowerCase() !== "northmarkweb.org") return null;
  return value.trim();
}

function retryDelay(attemptCount) {
  return retryDelaysSeconds[Math.min(Math.max(attemptCount - 1, 0), retryDelaysSeconds.length - 1)];
}

function stagingRecipientAllowlist(env) {
  const environment = env.EMAIL_DISPATCHER_ENVIRONMENT;
  if (environment === "production") return null;
  if (environment !== "staging") {
    throw new Error("EMAIL_DISPATCHER_ENVIRONMENT must be explicitly set to 'staging' or 'production'.");
  }

  const configured = env.STAGING_EMAIL_RECIPIENT_ALLOWLIST;
  const recipients = typeof configured === "string"
    ? configured.split(",").map((recipient) => recipient.trim())
    : [];
  if (recipients.length === 0 || recipients.some((recipient) => !isValidEmail(recipient))) {
    throw new Error("STAGING_EMAIL_RECIPIENT_ALLOWLIST must contain valid email addresses in staging.");
  }
  return new Set(recipients.map((recipient) => recipient.toLowerCase()));
}

async function idempotencyKey(notificationKey) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(notificationKey));
  const hex = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `northmark-${hex}`;
}

async function claimBatch(database, leaseToken) {
  const terminalized = await database.prepare(`UPDATE email_outbox
    SET status = 'failed',
        retryable = 0,
        lease_token = NULL,
        lease_expires_at = NULL,
        last_error = CASE
          WHEN idempotency_expires_at <= CURRENT_TIMESTAMP
            THEN 'Automatic retry stopped after the provider idempotency window expired.'
          ELSE 'Automatic retry stopped after the maximum attempts.'
        END,
        template_data = CASE
          WHEN email_type IN ('onboarding_invitation', 'onboarding_reminder')
            THEN json_set(template_data, '$.onboardingUrl', NULL)
          ELSE template_data
        END,
        updated_at = CURRENT_TIMESTAMP
    WHERE status IN ('pending', 'failed', 'processing')
      AND (status <> 'processing' OR lease_expires_at <= CURRENT_TIMESTAMP)
      AND (
        idempotency_expires_at <= CURRENT_TIMESTAMP
        OR attempt_count >= ?
      )
      AND (status <> 'failed' OR retryable <> 0)`).bind(maxAttempts).run();
  if (terminalized.meta?.changes) {
    console.error("Northmark email outbox items exhausted automatic delivery", {
      count: terminalized.meta.changes
    });
  }

  const results = await database.batch([
    database.prepare(`UPDATE email_outbox
      SET status = 'processing',
          lease_token = ?,
          lease_expires_at = datetime('now', ?),
          last_attempt_started_at = CURRENT_TIMESTAMP,
          idempotency_expires_at = COALESCE(
            idempotency_expires_at,
            datetime('now', '+${maxIdempotencyAgeHours} hours')
          ),
          attempt_count = attempt_count + 1,
          updated_at = CURRENT_TIMESTAMP
      WHERE id IN (
        SELECT id FROM email_outbox
        WHERE (
            status = 'pending'
            OR (status = 'failed' AND next_attempt_at <= CURRENT_TIMESTAMP)
            OR (status = 'processing' AND lease_expires_at <= CURRENT_TIMESTAMP)
          )
          AND attempt_count < ?
          AND retryable = 1
          AND (idempotency_expires_at IS NULL OR idempotency_expires_at > CURRENT_TIMESTAMP)
        ORDER BY next_attempt_at, created_at
        LIMIT ?
      )`).bind(leaseToken, `+${leaseMinutes} minutes`, maxAttempts, claimLimit),
    database.prepare(`SELECT id, notification_key, recipient_email, email_type,
        template_id, template_data, attempt_count, lease_token
      FROM email_outbox
      WHERE status = 'processing' AND lease_token = ?
      ORDER BY created_at`).bind(leaseToken)
  ]);
  return results[1]?.results ?? [];
}

function reminderUrl(siteUrl, token) {
  const site = new URL(siteUrl);
  const localHttp = site.protocol === "http:"
    && ["localhost", "127.0.0.1"].includes(site.hostname);
  if (site.protocol !== "https:" && !localHttp) {
    throw new Error("SITE_URL must use HTTPS for onboarding reminders.");
  }
  const url = new URL("/onboarding", site);
  url.hash = token;
  return url.href;
}

async function enqueueOnboardingReminders(database, siteUrl) {
  await database.prepare(`DELETE FROM onboarding_access_tokens
    WHERE expires_at <= CURRENT_TIMESTAMP`).bind().run();
  const candidates = await database.prepare(`SELECT id, package_id, customer_name,
      customer_email, onboarding_reminder_count
    FROM orders
    WHERE status = 'paid'
      AND onboarding_status <> 'submitted'
      AND project_status <> 'cancelled'
      AND onboarding_reminder_count < 3
      AND customer_email IS NOT NULL
      AND ${reminderDue}
    ORDER BY paid_at
    LIMIT 10`).all();

  let queued = 0;
  for (const order of candidates.results ?? []) {
    if (!isValidEmail(order.customer_email)) continue;
    const credential = await createOnboardingCredential();
    const reminderNumber = order.onboarding_reminder_count + 1;
    const key = `order:${order.id}:onboarding:reminder:${reminderNumber}:customer`;
    const statements = [
      database.prepare(`UPDATE orders
        SET onboarding_reminder_count = onboarding_reminder_count + 1,
            onboarding_reminded_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'paid'
          AND onboarding_status <> 'submitted'
        AND project_status <> 'cancelled'
          AND onboarding_reminder_count = ?
          AND onboarding_reminder_count < 3
          AND ${reminderDue}`).bind(order.id, order.onboarding_reminder_count),
      database.prepare(`INSERT OR IGNORE INTO onboarding_access_tokens (
        token_hash, order_id, expires_at
      ) SELECT ?, ?, datetime('now', '+30 days')
        WHERE changes() > 0`).bind(credential.tokenHash, order.id),
      database.prepare(`INSERT OR IGNORE INTO email_outbox (
        id, notification_key, recipient_email, email_type, template_id, template_data
      )
      SELECT ?, ?, ?, 'onboarding_reminder', 'onboarding_reminder', ?
      WHERE changes() > 0
        AND EXISTS (
          SELECT 1 FROM onboarding_access_tokens
          WHERE token_hash = ? AND order_id = ?
        )`).bind(
        crypto.randomUUID(),
        key,
        order.customer_email,
        JSON.stringify({
          orderId: order.id,
          packageId: order.package_id,
          customerName: order.customer_name,
          onboardingUrl: reminderUrl(siteUrl, credential.token)
        }),
        credential.tokenHash,
        order.id
      )
    ];
    const result = await database.batch(statements);
    if (result[2]?.meta?.changes) queued++;
  }
  return queued;
}

async function markSent(database, message, leaseToken, providerMessageId) {
  await database.prepare(`UPDATE email_outbox
    SET status = 'sent',
        provider_message_id = ?,
        delivered_at = CURRENT_TIMESTAMP,
        last_error = NULL,
        lease_token = NULL,
        lease_expires_at = NULL,
        template_data = CASE
          WHEN email_type IN ('onboarding_invitation', 'onboarding_reminder')
            THEN json_set(template_data, '$.onboardingUrl', NULL)
          ELSE template_data
        END,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'processing' AND lease_token = ?`)
    .bind(providerMessageId, message.id, leaseToken).run();
}

async function markFailed(
  database,
  message,
  leaseToken,
  error,
  retryable,
  terminalLogEvent = "Northmark email outbox item exhausted automatic delivery"
) {
  const terminal = !retryable || message.attempt_count >= maxAttempts;
  const delaySeconds = retryDelay(message.attempt_count);
  const safeError = String(error).replace(/[\r\n]+/g, " ").slice(0, 500);
  const result = await database.prepare(`UPDATE email_outbox
    SET status = ?,
        last_error = ?,
        retryable = ?,
        template_data = CASE
          WHEN ? = 0 AND email_type IN ('onboarding_invitation', 'onboarding_reminder')
            THEN json_set(template_data, '$.onboardingUrl', NULL)
          ELSE template_data
        END,
        next_attempt_at = CASE
          WHEN ? = 1 THEN datetime('now', ?)
          ELSE next_attempt_at
        END,
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'processing' AND lease_token = ?`)
    .bind(
      "failed",
      safeError,
      terminal ? 0 : 1,
      terminal ? 0 : 1,
      terminal ? 0 : 1,
      `+${delaySeconds} seconds`,
      message.id,
      leaseToken
    ).run();
  if (terminal && result.meta?.changes) {
    console.error(terminalLogEvent, {
      id: message.id,
      emailType: message.email_type,
      attemptCount: message.attempt_count,
      reason: safeError
    });
  }
}

function parseTemplateData(value) {
  const data = JSON.parse(value);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Email template data is invalid.");
  }
  return data;
}

async function deliver(database, message, leaseToken, env, fetchImpl, allowedStagingRecipients) {
  const apiKey = typeof env.RESEND_API_KEY === "string" ? env.RESEND_API_KEY.trim() : "";
  const from = senderAddress(env.RESEND_FROM_EMAIL);
  if (!apiKey || !from) {
    await markFailed(database, message, leaseToken, "Resend sender configuration is incomplete.", true);
    return;
  }
  if (!isValidEmail(message.recipient_email)) {
    await markFailed(database, message, leaseToken, "Recipient email address is invalid.", false);
    return;
  }
  if (
    allowedStagingRecipients
    && !allowedStagingRecipients.has(message.recipient_email.trim().toLowerCase())
  ) {
    await markFailed(
      database,
      message,
      leaseToken,
      "Recipient is not on the staging email allowlist.",
      false,
      "Northmark staging email blocked by recipient allowlist"
    );
    return;
  }

  let rendered;
  try {
    rendered = renderEmail(message.email_type, parseTemplateData(message.template_data), {
      siteUrl: env.SITE_URL
    });
  } catch {
    await markFailed(database, message, leaseToken, "Email template data could not be rendered.", false);
    return;
  }
  if (!rendered) {
    await markFailed(database, message, leaseToken, "Email template is not supported.", false);
    return;
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    "Idempotency-Key": await idempotencyKey(message.notification_key)
  };
  const replyTo = isValidEmail(env.NORTHMARK_REPLY_TO) ? env.NORTHMARK_REPLY_TO.trim() : null;

  let response;
  try {
    response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers,
      body: JSON.stringify({
        from,
        to: [message.recipient_email],
        ...(replyTo ? { reply_to: replyTo } : {}),
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text
      })
    });
  } catch {
    await markFailed(database, message, leaseToken, "Resend request outcome is unknown.", true);
    return;
  }

  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    const retryable = response.status === 429 || response.status >= 500;
    await markFailed(
      database,
      message,
      leaseToken,
      `Resend returned HTTP ${response.status}.`,
      retryable
    );
    return;
  }

  if (typeof payload.id !== "string" || !payload.id) {
    await markFailed(database, message, leaseToken, "Resend response omitted the message ID.", true);
    return;
  }
  await markSent(database, message, leaseToken, payload.id);
}

export async function dispatchOutbox(env, { fetchImpl = fetch } = {}) {
  const allowedStagingRecipients = stagingRecipientAllowlist(env);
  if (!env.NORTHMARK_DB) throw new Error("Northmark D1 is not configured for email delivery.");
  if (
    typeof env.RESEND_API_KEY !== "string"
    || !env.RESEND_API_KEY.trim()
    || !senderAddress(env.RESEND_FROM_EMAIL)
  ) {
    throw new Error("Resend sender configuration is incomplete.");
  }
  if (typeof env.SITE_URL !== "string" || !env.SITE_URL.trim()) {
    throw new Error("SITE_URL is not configured for email rendering.");
  }
  await enqueueOnboardingReminders(env.NORTHMARK_DB, env.SITE_URL);
  const leaseToken = crypto.randomUUID();
  const messages = await claimBatch(env.NORTHMARK_DB, leaseToken);
  for (const message of messages) {
    await deliver(env.NORTHMARK_DB, message, leaseToken, env, fetchImpl, allowedStagingRecipients);
  }
  return messages.length;
}

export async function dispatchStagingOutbox(env, options) {
  return dispatchOutbox({
    ...env,
    EMAIL_DISPATCHER_ENVIRONMENT: "staging"
  }, options);
}

export default {
  async scheduled(_event, env, context) {
    context.waitUntil(dispatchOutbox(env));
  }
};
