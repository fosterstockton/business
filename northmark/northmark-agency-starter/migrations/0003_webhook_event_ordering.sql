ALTER TABLE subscriptions ADD COLUMN last_subscription_event_created INTEGER;
ALTER TABLE subscriptions ADD COLUMN latest_invoice_created INTEGER;
ALTER TABLE subscriptions ADD COLUMN latest_invoice_event_created INTEGER;
