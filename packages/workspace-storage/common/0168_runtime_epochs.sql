CREATE TABLE IF NOT EXISTS {{schema}}.tf_runtime_epochs (
  run_id uuid NOT NULL,
  step_id text NOT NULL,
  epoch integer NOT NULL CHECK (epoch > 0),
  executor uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('native','external')),
  adapter text NOT NULL,
  reason text NOT NULL,
  process_id integer NOT NULL,
  acknowledged_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  worker_pid integer NOT NULL CHECK(worker_pid > 0),
  automatic boolean NOT NULL,
  profile jsonb NOT NULL,
  PRIMARY KEY(run_id,step_id,epoch),
  UNIQUE(run_id,step_id,executor)
);
GRANT SELECT,INSERT ON {{schema}}.tf_runtime_epochs TO {{runtime}};
CREATE TABLE IF NOT EXISTS {{schema}}.tf_runtime_dispatches (
  run_id uuid NOT NULL,
  step_id text NOT NULL,
  epoch integer NOT NULL,
  token uuid NOT NULL,
  worker_pid integer NOT NULL CHECK(worker_pid > 0),
  PRIMARY KEY(run_id,step_id),
  FOREIGN KEY(run_id,step_id,epoch) REFERENCES {{schema}}.tf_runtime_epochs(run_id,step_id,epoch)
);
GRANT SELECT,INSERT,DELETE ON {{schema}}.tf_runtime_dispatches TO {{runtime}};
