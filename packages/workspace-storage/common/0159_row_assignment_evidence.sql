ALTER TABLE {{schema}}.tf_row_assignments
  ADD COLUMN completion_hold text CHECK (completion_hold IN ('agent','person','reconcile')),
  ADD COLUMN hold_checked_at timestamptz;
GRANT SELECT (completion_hold,hold_checked_at), UPDATE (completion_hold,hold_checked_at) ON {{schema}}.tf_row_assignments TO {{runtime}};
CREATE INDEX tf_assignment_hold_sweep ON {{schema}}.tf_row_assignments(hold_checked_at NULLS FIRST,table_id,row_id)
  WHERE completion_hold IS NOT NULL AND run_state='waiting';

CREATE TABLE {{schema}}.tf_row_assignment_requirements (
  id uuid PRIMARY KEY,
  table_id uuid NOT NULL REFERENCES {{schema}}.tf_table_catalog(id),
  row_id uuid NOT NULL,
  generation bigint NOT NULL CHECK (generation > 0),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 500),
  verifier text NOT NULL CHECK (verifier IN ('readback','person')),
  target jsonb,
  CHECK ((verifier='readback') = (target IS NOT NULL)),
  created_by_membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  withdrawn_at timestamptz,
  withdrawn_by_membership_id uuid REFERENCES {{schema}}.tf_memberships(id),
  CHECK ((withdrawn_at IS NULL) = (withdrawn_by_membership_id IS NULL)),
  UNIQUE (id, generation)
);
CREATE INDEX tf_row_assignment_requirements_row ON {{schema}}.tf_row_assignment_requirements(table_id,row_id,generation,created_at)
  WHERE withdrawn_at IS NULL;

CREATE TABLE {{schema}}.tf_row_assignment_evidence (
  id uuid PRIMARY KEY,
  requirement_id uuid NOT NULL,
  generation bigint NOT NULL,
  source text NOT NULL CHECK (source IN ('tool-call','person')),
  task_id uuid,
  call_id uuid,
  membership_id uuid REFERENCES {{schema}}.tf_memberships(id),
  record_id text CHECK (char_length(record_id) BETWEEN 1 AND 500),
  summary text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((source = 'tool-call') = (task_id IS NOT NULL AND call_id IS NOT NULL)),
  CHECK ((source = 'person') = (membership_id IS NOT NULL)),
  UNIQUE (requirement_id, call_id),
  FOREIGN KEY (requirement_id, generation) REFERENCES {{schema}}.tf_row_assignment_requirements(id, generation)
);
CREATE INDEX tf_row_assignment_evidence_requirement ON {{schema}}.tf_row_assignment_evidence(requirement_id,generation);

CREATE TABLE {{schema}}.tf_row_assignment_reconciliations (
  id uuid PRIMARY KEY,
  table_id uuid NOT NULL REFERENCES {{schema}}.tf_table_catalog(id),
  row_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  observation text NOT NULL CHECK (observation IN ('completed','not-performed','still-unknown')),
  resolves_conflict boolean NOT NULL DEFAULT false CHECK (NOT resolves_conflict OR observation<>'still-unknown'),
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  provider_record_id text CHECK (char_length(provider_record_id) BETWEEN 1 AND 500),
  notes text NOT NULL CHECK (char_length(notes) BETWEEN 1 AND 8192),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (observation <> 'completed' OR provider_record_id IS NOT NULL)
);
CREATE INDEX tf_row_assignment_reconciliations_row ON {{schema}}.tf_row_assignment_reconciliations(table_id,row_id,operation_id);

REVOKE ALL ON {{schema}}.tf_row_assignment_requirements, {{schema}}.tf_row_assignment_evidence,
  {{schema}}.tf_row_assignment_reconciliations FROM PUBLIC;
GRANT SELECT, INSERT ON {{schema}}.tf_row_assignment_requirements, {{schema}}.tf_row_assignment_evidence,
  {{schema}}.tf_row_assignment_reconciliations TO {{runtime}};
GRANT UPDATE (withdrawn_at, withdrawn_by_membership_id) ON {{schema}}.tf_row_assignment_requirements TO {{runtime}};
