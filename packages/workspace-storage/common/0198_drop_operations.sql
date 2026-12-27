DROP TRIGGER IF EXISTS tf_capture_operation_change ON {{schema}}.tf_table_row_history_data;
DROP FUNCTION IF EXISTS {{schema}}.tf_capture_operation_change();
DROP TABLE IF EXISTS {{schema}}.tf_operation_changes;
DROP TABLE IF EXISTS {{schema}}.tf_operation_switches;
DROP TABLE IF EXISTS {{schema}}.tf_operation_work;
DROP TABLE IF EXISTS {{schema}}.tf_operation_rules;
DROP TABLE IF EXISTS {{schema}}.tf_operations;

-- Sample runs still holding credits have no worker left to settle them, so their holds are returned.
DO $$
DECLARE held numeric;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(trim(both '"' from '{{schema}}') || ':credits', 761040));
  WITH released AS (
    UPDATE {{schema}}.tf_credit_usage SET charged=0, provider_pico_usd=0
    WHERE id LIKE 'operation-sample:%' AND charged IS NULL RETURNING reserved
  )
  SELECT COALESCE(sum(reserved),0) INTO held FROM released;
  IF held > 0 AND to_regclass('{{schema}}.tf_credit_account') IS NOT NULL THEN
    UPDATE {{schema}}.tf_credit_account SET available=available+held WHERE id=1;
  END IF;
END $$;
