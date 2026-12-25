ALTER TABLE {{schema}}.tf_table_row_history_data ADD COLUMN IF NOT EXISTS typed boolean;
ALTER TABLE {{schema}}.tf_row_thread_items ADD COLUMN IF NOT EXISTS typed boolean;
ALTER TABLE {{schema}}.tf_row_attachments ADD COLUMN IF NOT EXISTS typed boolean;
CREATE OR REPLACE VIEW {{schema}}.tf_table_row_history AS
  SELECT h.id,h.table_id,h.row_id,h.generation_id,h.token,h.actor,h.operation,h.field_ids,h.outcome,
    CASE WHEN h.operation='transform' THEN g.activated_at ELSE h.created_at END AS created_at,
    CASE WHEN h.operation='transform' THEN g.activated_at+interval '30 days' ELSE h.recoverable_until END AS recoverable_until,
    h.values,h.before_values,h.typed
  FROM {{schema}}.tf_table_row_history_data h JOIN {{schema}}.tf_table_generations g ON g.id=h.generation_id
  WHERE h.operation<>'transform' OR g.activated_at IS NOT NULL;
