ALTER TABLE {{schema}}.tf_recognition_receipts DROP CONSTRAINT IF EXISTS tf_recognition_receipts_source_check;
ALTER TABLE {{schema}}.tf_recognition_receipts ADD CONSTRAINT tf_recognition_receipts_source_check
  CHECK (source IS NULL OR source ~ '^(attachment|row-attachment|file|google|link):[A-Za-z0-9_-]{1,200}$');
