ALTER TABLE orders ADD COLUMN checkout_request_id TEXT;
CREATE UNIQUE INDEX orders_checkout_request_id_idx ON orders (checkout_request_id);

ALTER TABLE subscriptions ADD COLUMN checkout_request_id TEXT;
CREATE UNIQUE INDEX subscriptions_checkout_request_id_idx ON subscriptions (checkout_request_id);
