ALTER TABLE {{schema}}.tf_coding_runs
  ADD COLUMN IF NOT EXISTS completion text NOT NULL DEFAULT 'open'
    CHECK (completion = 'open' OR (pull_request AND completion IN ('ready','merge'))),
  ADD COLUMN IF NOT EXISTS pull_checkpoint jsonb
    CHECK (pull_checkpoint IS NULL OR (completion <> 'open' AND octet_length(pull_checkpoint::text) <= 262144));
GRANT UPDATE (pull_checkpoint) ON {{schema}}.tf_coding_runs TO {{runtime}};
