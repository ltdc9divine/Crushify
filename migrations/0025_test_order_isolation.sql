ALTER TABLE orders
  ADD COLUMN is_test_order INTEGER NOT NULL DEFAULT 0
    CHECK (is_test_order IN (0, 1));

CREATE INDEX idx_orders_test_order_status
  ON orders(is_test_order, status, created_at);

CREATE TRIGGER orders_test_order_immutable
BEFORE UPDATE OF is_test_order ON orders
WHEN NEW.is_test_order <> OLD.is_test_order
BEGIN
  SELECT RAISE(ABORT, 'order test classification is immutable');
END;
