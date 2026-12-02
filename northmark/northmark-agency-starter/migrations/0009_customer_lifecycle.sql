ALTER TABLE orders ADD COLUMN paid_at TEXT;
ALTER TABLE orders ADD COLUMN project_status TEXT NOT NULL DEFAULT 'awaiting_payment'
  CHECK (project_status IN (
    'awaiting_payment', 'awaiting_onboarding', 'onboarding_submitted',
    'in_progress', 'awaiting_customer_review', 'completed', 'cancelled'
  ));
ALTER TABLE orders ADD COLUMN onboarding_status TEXT NOT NULL DEFAULT 'not_started'
  CHECK (onboarding_status IN ('not_started', 'in_progress', 'submitted'));
ALTER TABLE orders ADD COLUMN onboarding_token_hash TEXT;
ALTER TABLE orders ADD COLUMN onboarding_token_expires_at TEXT;
ALTER TABLE orders ADD COLUMN onboarding_reminder_count INTEGER NOT NULL DEFAULT 0
  CHECK (onboarding_reminder_count BETWEEN 0 AND 3);
ALTER TABLE orders ADD COLUMN onboarding_reminded_at TEXT;

CREATE TABLE onboarding_access_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX onboarding_access_tokens_order_idx
  ON onboarding_access_tokens (order_id, expires_at);

UPDATE orders
SET paid_at = COALESCE(paid_at, updated_at),
    project_status = 'awaiting_onboarding'
WHERE status = 'paid'
  AND project_status = 'awaiting_payment';

CREATE UNIQUE INDEX orders_onboarding_token_hash_idx
  ON orders (onboarding_token_hash)
  WHERE onboarding_token_hash IS NOT NULL;

CREATE INDEX orders_onboarding_reminder_idx
  ON orders (status, onboarding_status, paid_at);

CREATE INDEX subscriptions_customer_email_idx
  ON subscriptions (customer_email);

ALTER TABLE email_outbox ADD COLUMN lease_token TEXT;
ALTER TABLE email_outbox ADD COLUMN last_attempt_started_at TEXT;
ALTER TABLE email_outbox ADD COLUMN idempotency_expires_at TEXT;
ALTER TABLE email_outbox ADD COLUMN provider_message_id TEXT;
ALTER TABLE email_outbox ADD COLUMN retryable INTEGER NOT NULL DEFAULT 1
  CHECK (retryable IN (0, 1));

CREATE INDEX email_outbox_recipient_created_idx
  ON email_outbox (recipient_email, created_at);

CREATE TABLE onboarding_submissions (
  order_id TEXT PRIMARY KEY NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'submitted')),
  data_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(data_json)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  submitted_at TEXT
);

CREATE TABLE onboarding_files (
  id TEXT PRIMARY KEY NOT NULL,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  content_type TEXT NOT NULL
    CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/plain')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 10485760),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX onboarding_files_order_idx
  ON onboarding_files (order_id, created_at);

CREATE TABLE order_status_history (
  id TEXT PRIMARY KEY NOT NULL,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('system', 'customer', 'owner')),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX order_status_history_order_idx
  ON order_status_history (order_id, created_at);
