ALTER TABLE subscriptions ADD COLUMN customer_contact_event_created INTEGER;

ALTER TABLE email_outbox ADD COLUMN lease_expires_at TEXT;

CREATE INDEX email_outbox_processing_lease_idx
  ON email_outbox (status, lease_expires_at);

CREATE TABLE stripe_invoice_states (
  invoice_id TEXT PRIMARY KEY NOT NULL,
  stripe_subscription_id TEXT NOT NULL,
  latest_event_created INTEGER,
  latest_event_id TEXT,
  status TEXT NOT NULL
    CHECK (status IN ('paid', 'payment_failed', 'requires_action')),
  state_changed INTEGER NOT NULL DEFAULT 0
    CHECK (state_changed IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX stripe_invoice_states_subscription_idx
  ON stripe_invoice_states (stripe_subscription_id, invoice_id);

INSERT INTO stripe_invoice_states (
  invoice_id, stripe_subscription_id, latest_event_created, latest_event_id,
  status, state_changed
)
SELECT
  latest_invoice_id, stripe_subscription_id, latest_invoice_event_created, NULL,
  latest_invoice_status, 0
FROM subscriptions
WHERE latest_invoice_id IS NOT NULL
  AND latest_invoice_status IN ('paid', 'payment_failed', 'requires_action');
