ALTER TABLE orders ADD COLUMN package_id TEXT;
ALTER TABLE orders ADD COLUMN stripe_customer_id TEXT;
ALTER TABLE orders ADD COLUMN project_id TEXT;

ALTER TABLE stripe_webhook_events ADD COLUMN processed_at TEXT;

CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY NOT NULL,
  stripe_checkout_session_id TEXT UNIQUE,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT UNIQUE,
  plan_id TEXT NOT NULL,
  project_id TEXT,
  amount_total INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  source TEXT NOT NULL DEFAULT 'website',
  latest_invoice_id TEXT,
  latest_invoice_status TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX subscriptions_customer_id_idx ON subscriptions (stripe_customer_id);
CREATE INDEX subscriptions_project_id_idx ON subscriptions (project_id);
