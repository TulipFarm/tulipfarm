ALTER TABLE {{schema}}.tf_coding_runs ADD COLUMN IF NOT EXISTS pull_request BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE {{schema}}.tf_coding_runs ADD COLUMN IF NOT EXISTS pr_title TEXT;
