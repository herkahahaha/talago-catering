DO $$
BEGIN
  IF EXISTS (SELECT payment_id FROM refunds GROUP BY payment_id HAVING COUNT(*) > 1) THEN
    RAISE EXCEPTION 'Cannot add refunds_payment_id_uq: duplicate refund rows exist for a payment. Reconcile duplicates before migrating.';
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS refunds_payment_id_uq ON refunds USING btree (payment_id);
