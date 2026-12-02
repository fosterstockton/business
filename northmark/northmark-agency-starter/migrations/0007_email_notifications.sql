ALTER TABLE subscriptions ADD COLUMN customer_name TEXT;
ALTER TABLE subscriptions ADD COLUMN customer_email TEXT;

CREATE TABLE email_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  notification_key TEXT NOT NULL UNIQUE,
  recipient_email TEXT NOT NULL,
  email_type TEXT NOT NULL,
  template_id TEXT NOT NULL,
  template_data TEXT NOT NULL CHECK (json_valid(template_data)),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'sent', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  delivered_at TEXT,
  next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX email_outbox_retry_idx
  ON email_outbox (status, next_attempt_at, created_at);
